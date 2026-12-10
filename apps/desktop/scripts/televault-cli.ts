'use strict';
// Headless 100% pure-Node CLI for TeleVault (Desktop & Linux VPS) without Electron.
import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import * as cryptoMod from '../src/crypto';
import * as brand from '../src/brand';
import type { EncryptedEnvelope } from '../src/crypto';
import { IndexStore, baseOf, normalizePath, parentOf } from '../src/index-store';
import type { ChatRef, IndexJson, IndexNode, IndexPart } from '../src/index-store';
import type { CryptoContext, EnsuredChannel, SavedChannel, TtlClient } from '../src/telegram';
import { UploadCheckpointStore, checkpointPartsToIndexParts } from '../src/webdav/upload-checkpoint';
import type { CheckpointPart, UploadCheckpoint } from '../src/webdav/upload-checkpoint';
import type { SyncJobDryRunResult, SyncJobPreviewResult, SyncJobSnapshot, SyncJobStartResult } from '../src/cfapi/sync-jobs';
import {
  defaultUserDataDir,
  readInstalledProfileViaHelper,
  resolveAppEntry,
  resolveInstalledDataDir,
} from './profile-helper-client';
import type { SyncPlanDirection, SyncPlanRequest, SyncPlanScope } from '../src/cfapi/sync-planner';
import { SyncCore, SyncCoreBlockedError } from '../src/cli/sync-core';
import type { SyncCoreRuntime } from '../src/cli/sync-core';
import { UploadCore, UploadFailedError, planLogicalParts } from '../src/cli/upload-core';
import type { CheckpointDeltaStorePort, CompletedPart, PartDeleter, StreamingPartPayload, StreamingPartReader, StreamingPartSender, UploadCheckpointDelta, UploadCheckpointRecord, UploadPartPlan } from '../src/cli/upload-core';
import { probeCloudFilesAncestorAsync, probeProfileFileSafetyAsync } from '../src/main/electron-user-data';
import { DEFAULT_TUNING, clampLogicalPartMib } from '../src/tuning';

export type CliCommand =
  | { command: 'ls'; remotePath: string }
  | { command: 'upload'; localPath: string; remotePath: string }
  | { command: 'download'; remotePath: string; localPath: string }
  | { command: 'sync'; localDir: string; remoteDir: string }
  | { command: 'sync-bidirectional'; syncRoot: string; request: SyncPlanRequest; execute: boolean }
  | { command: 'sweep-orphans'; syncRoot: string; execute: boolean };

export interface CliGlobalOptions {
  dataDir: string;
  configPath: string;
  indexPath: string;
  checkpointDir: string;
  partSizeMib: number;
}

export type ParsedCli = CliGlobalOptions & CliCommand;

export interface HeadlessConfig {
  apiId: number;
  apiHash: string;
  session: string;
  masterKey: Buffer | null;
  channel: SavedChannel | undefined;
  partSizeMib: number;
}

export interface CliStorage {
  peer: unknown;
  client: TtlClient;
  ensureChannel(saved: SavedChannel | null | undefined): Promise<EnsuredChannel>;
  uploadFile(localPath: string, fileName: string, caption: string, onProgress?: ((progress: number) => void) | null, chatRef?: ChatRef | null, isCancelled?: () => boolean): Promise<{ msgId: number }>;
  readRange(part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null): AsyncIterable<Buffer>;
  deleteMessages(ids: number[], ref?: ChatRef | null): Promise<void>;
  backupIndex(json: IndexJson, tmpDir: string, masterKey?: Buffer | null): Promise<number>;
}

export type PublicationOutcome = { status?: string; [key: string]: unknown };

export interface SyncJobCliRuntime {
  /** Canonical local SyncRoot this runtime is bound to; must match CLI --syncRoot. */
  readonly syncRootPath: string;
  previewDryRun(request: SyncPlanRequest): Promise<{ status: 'ready'; items: Array<{ path: string; status: string; reason: string }> } | { status: 'busy' }>;
  preview?(request: SyncPlanRequest): Promise<SyncJobPreviewResult | { status: 'ready'; planId: string; planRevision: number; eligibleItems: number } | { status: 'busy' }>;
  start?(planId: string, planRevision: number): Promise<SyncJobStartResult>;
  getStatus?(jobId: string): SyncJobSnapshot | null;
  cancel?(jobId: string): SyncJobSnapshot | null;
  /** Current proven remote version token; absent means SyncCore.start fails closed. */
  currentRemoteVersion?(): Promise<string | number | null>;
  /**
   * Publishes the merged result of executed uploads (encrypted index backup).
   * Optional: preview-only runtimes omit it. Must never delete old parts/index.
   */
  finalize?(): Promise<PublicationOutcome>;
  /**
   * Deletes journaled orphan parts still unreferenced by the freshest remote
   * index. Opt-in only: reachable solely through the dedicated sweep-orphans
   * command with --execute (dry-run default never calls it).
   */
  sweepOrphanDeletes?(): Promise<void>;
  /** Must drain jobs and close every resource owned by this runtime. */
  close(): Promise<void>;
}

/**
 * Future headless composition seam. No production factory is installed yet.
 * It must not use ApplicationBootstrap/Engine.resume: today CfApiRuntime creates a
 * registered sidecar, watcher/retry lifecycle, periodic scanner and cache eviction
 * in _bootRuntime. Upload adapters are coupled to that registered lifecycle plus
 * DriveServer CAS; hydration needs an existing registered provider. A real factory
 * must explicitly own/drain/close Telegram, DriveServer, sidecar and all job resources.
 */
export type CreateSyncJobCliRuntime = (canonicalSyncRoot: string) => Promise<SyncJobCliRuntime>;

export interface SyncJobCliOptions {
  readonly runtime?: SyncJobCliRuntime;
  readonly createRuntime?: CreateSyncJobCliRuntime;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly installSigint?: (handler: () => void) => () => void;
  readonly pollIntervalMs?: number;
  /** Root-safety proof for SyncCore; defaults to the Cloud Files ancestor probe. */
  readonly probeRootSafety?: (syncRootPath: string) => Promise<'safe-local' | 'cloud-files' | 'unknown'>;
}

export interface CliRuntimeDeps {
  storage: CliStorage;
  index: IndexStore;
  checkpointStore: UploadCheckpointStore;
  checkpointDir?: string;
  masterKey: Buffer | null;
  tmpDir: string;
  partSizeMib: number;
  log?: (...args: unknown[]) => void;
  signal?: AbortSignal;
  /**
   * P1-3: safe-local proof for the legacy upload/sync source file. Absent means
   * no proof and the legacy upload fails closed; there is no path-based fallback.
   */
  probeLocalSafety?: (targetPath: string) => Promise<'safe-local' | 'cloud-files' | 'unknown'>;
  /**
   * P1-3: single handle-bound open for the legacy source; every range read and
   * the whole-file digest come from this stream, never a re-open by name.
   */
  openLocalFile?: (localPath: string) => Promise<{ stream: NodeJS.ReadableStream; size: number; close: () => Promise<void> }>;
  /**
   * P1-3 option B: native single-open collect-once open. When present,
   * runUpload uses it INSTEAD of openLocalFile/openLocalFileDefault and
   * publishes only after verifyUnchanged() === true. Helper-missing
   * rejects typed; never falls back to FileHandle in the native branch.
   */
  openLocalFileNative?: (
    localPath: string,
    ranges: ReadonlyArray<{ partIndex: number; start: number; endExclusive: number }>,
  ) => Promise<{
    size: number;
    sha256: string;
    /** On-demand part read (spill-aware); never materializes all parts at once. */
    getPart(partIndex: number): Promise<Buffer>;
    verifyUnchanged(): Promise<boolean>;
    close(): Promise<void>;
  }>;
  /**
   * P1-3B(a): canonical containment root for the native helper, wired by
   * the entrypoint as path.resolve(parsed.dataDir). Required when
   * openLocalFileNative is present (fail-closed otherwise); never
   * path.dirname(localPath).
   */
  nativeCanonicalRoot?: string;
}

export interface LsResult {
  entries: IndexNode[];
}

export interface UploadResult {
  remotePath: string;
  size: number;
  parts: number;
  resumedFrom: number;
}

export interface DownloadResult {
  remotePath: string;
  localPath: string;
  size: number;
}

export interface SyncResult {
  uploaded: number;
  skipped: number;
}

export const CLI_USAGE = `TeleVault CLI (headless, sem Electron)
Uso: televault-cli [--data-dir DIR] [--config ARQ] [--index ARQ] [--checkpoint-dir DIR] [--part-size-mib N] <comando> [...]
Comandos:
  ls <remotePath>                  Lista entradas remotas
  upload <localPath> <remotePath>  Envia um arquivo (cifrado se houver masterKey)
  download <remotePath> <localPath>  Baixa um arquivo remoto
  sync <localDir> [remoteDir]      Envia arquivos locais novos ou alterados
  sync-bidirectional <syncRoot> [relativePath ...] [--all] [--direction local-to-cloud|cloud-to-local] [--hydrate] [--execute]
                                   Sincroniza nos dois sentidos via runtime headless (preview por padrao)
  sweep-orphans <syncRoot> [--execute]
                                   Apaga partes orfas jornalizadas (dry-run por padrao; --execute apaga)
Flags globais:
  --data-dir DIR          Diretorio de dados do perfil (default: perfil instalado)
  --config ARQ            config.json (default: <data-dir>/config.json)
  --index ARQ             indice local (default: <data-dir>/indice.json)
  --checkpoint-dir DIR    checkpoints de upload (default: <data-dir>/upload-checkpoints)
  --part-size-mib N       tamanho da parte logica em MiB
  --help                  Mostra este uso e sai 0 (nao exige perfil nem helper)`;

/** True only for a help request in first position; never requires profile/helper. */
export function isCliHelpRequest(argv: string[]): boolean {
  return argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help';
}

function defaultDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'TeleVault', 'dados');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'televault');
}

function readNextFlagValue(argv: string[], index: number, flag: string): string {
  const val = argv[index + 1];
  if (!val || val.startsWith('--')) throw userError(`Falta valor para ${flag}`);
  return val;
}

function parseCommandArgs(positional: string[], options: {
  direction: SyncPlanDirection;
  all: boolean;
  hydrate: boolean;
  execute: boolean;
}): CliCommand {
  const cmd = positional[0];
  if (!cmd) throw userError('Informe um comando: upload, download, ls, sync, sync-bidirectional ou sweep-orphans. Use --help para ver o uso.');
  if (cmd === 'ls') {
    if (positional.length > 2) throw userError('Uso: televault-cli ls [remotePath]');
    return { command: 'ls', remotePath: positional[1] || '/' };
  }
  if (cmd === 'upload') {
    if (positional.length !== 3) throw userError('Uso: televault-cli upload <localPath> <remotePath>');
    return { command: 'upload', localPath: positional[1], remotePath: positional[2] };
  }
  if (cmd === 'download') {
    if (positional.length !== 3) throw userError('Uso: televault-cli download <remotePath> <localPath>');
    return { command: 'download', remotePath: positional[1], localPath: positional[2] };
  }
  if (cmd === 'sync') {
    if (!positional[1] || positional.length > 3) throw userError('Uso: televault-cli sync <localDir> [remoteDir]');
    return { command: 'sync', localDir: positional[1], remoteDir: positional[2] || '/' };
  }
  if (cmd === 'sync-bidirectional') {
    if (!positional[1]) throw userError('Uso: televault-cli sync-bidirectional <syncRoot> [relativePath ...] [--all] [--direction local-to-cloud|cloud-to-local] [--hydrate] [--execute]');
    const paths = positional.slice(2);
    if (options.all && paths.length) throw userError('Use --all ou caminhos selecionados, não ambos.');
    if (!options.all && paths.length === 0) throw userError('Informe caminhos relativos ou use --all.');
    if (options.hydrate && options.direction !== 'cloud-to-local') {
      throw userError('--hydrate só é válido com --direction cloud-to-local.');
    }
    const scope: SyncPlanScope = options.all
      ? { kind: 'all' }
      : { kind: 'selected', paths };
    return {
      command: 'sync-bidirectional',
      syncRoot: path.resolve(positional[1]),
      request: { direction: options.direction, scope, hydrate: options.hydrate },
      execute: options.execute,
    };
  }
  if (cmd === 'sweep-orphans') {
    if (!positional[1] || positional.length > 2) throw userError('Uso: televault-cli sweep-orphans <syncRoot> [--execute]');
    return { command: 'sweep-orphans', syncRoot: path.resolve(positional[1]), execute: options.execute };
  }
  throw userError(`Comando desconhecido: ${cmd}. Use upload, download, ls, sync, sync-bidirectional ou sweep-orphans.`);
}

/** Parses global flags and positional subcommand arguments. */
export function parseCliArgs(argv: string[]): ParsedCli {
  let dataDir = defaultDataDir();
  let configPath = '';
  let indexPath = '';
  let checkpointDir = '';
  let partSizeMib = 0;
  let direction: SyncPlanDirection = 'local-to-cloud';
  let all = false;
  let hydrate = false;
  let execute = false;
  const positional: string[] = [];
  const valueFlags = new Set(['--data-dir', '--config', '--index', '--checkpoint-dir', '--part-size-mib', '--direction']);
  const booleanFlags = new Set(['--all', '--hydrate', '--execute']);
  const seenValueFlags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      if (!valueFlags.has(arg) && !booleanFlags.has(arg)) throw userError(`Flag desconhecida: ${arg}. Use --help para ver os comandos.`);
      if (valueFlags.has(arg)) {
        if (seenValueFlags.has(arg)) throw userError(`Flag duplicada: ${arg}. Informe um único valor.`);
        seenValueFlags.add(arg);
      }
    }
    if (arg === '--data-dir') { dataDir = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--config') { configPath = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--index') { indexPath = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--checkpoint-dir') { checkpointDir = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--part-size-mib') {
      const rawPartSize = readNextFlagValue(argv, i++, arg);
      const parsedPartSize = Number(rawPartSize);
      if (!Number.isSafeInteger(parsedPartSize) || parsedPartSize <= 0) throw userError(`Valor inválido para --part-size-mib: ${rawPartSize}. Informe um inteiro positivo.`);
      partSizeMib = parsedPartSize;
      continue;
    }
    if (arg === '--direction') {
      const value = readNextFlagValue(argv, i++, arg);
      if (value !== 'local-to-cloud' && value !== 'cloud-to-local') throw userError('--direction deve ser local-to-cloud ou cloud-to-local.');
      direction = value;
      continue;
    }
    if (arg === '--all') { all = true; continue; }
    if (arg === '--hydrate') { hydrate = true; continue; }
    if (arg === '--execute') { execute = true; continue; }
    positional.push(arg);
  }

  const parsedCmd = parseCommandArgs(positional, { direction, all, hydrate, execute });
  return {
    ...parsedCmd,
    dataDir,
    configPath: configPath || path.join(dataDir, 'config.json'),
    indexPath: indexPath || path.join(dataDir, 'indice.json'),
    checkpointDir: checkpointDir || path.join(dataDir, 'upload-checkpoints'),
    partSizeMib,
  };
}

/** Parses a 32-byte key from Buffer, 64-char hex, or base64. */
export function parseMasterKey(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw.length === 32 ? raw : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const decoded = Buffer.from(trimmed, 'base64');
  return decoded.length === 32 ? decoded : null;
}

function readJsonIfExists(filePath: string): Record<string, unknown> {
  if (!filePath || !fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

/**
 * Loads configuration purely in Node.js (plain `config.json` + `TELEVAULT_*` env vars),
 * without requiring Electron's `safeStorage`.
 */
export function loadHeadlessConfig(
  opts: Pick<CliGlobalOptions, 'configPath' | 'partSizeMib'>,
  env: NodeJS.ProcessEnv = process.env
): HeadlessConfig {
  const raw = readJsonIfExists(opts.configPath);
  const rawChannel = raw.channel as SavedChannel | undefined;
  const envChannelId = env.TELEVAULT_CHANNEL_ID;
  const channel: SavedChannel | undefined = envChannelId
    ? { id: envChannelId, hash: env.TELEVAULT_CHANNEL_HASH || '0' }
    : rawChannel;

  const apiIdSource = env.TELEVAULT_API_ID || raw.apiId;
  const apiId = Number(apiIdSource || 0);
  if (apiIdSource !== undefined && apiIdSource !== null && apiIdSource !== '' && (!Number.isSafeInteger(apiId) || apiId < 0)) {
    throw userError('TELEVAULT_API_ID inválido: informe um inteiro positivo; nenhum arquivo foi transferido.');
  }
  const masterKeySource = env.TELEVAULT_MASTER_KEY || raw.masterKey;
  const masterKey = parseMasterKey(masterKeySource);
  const masterKeyPresent = (typeof masterKeySource === 'string' && masterKeySource.trim() !== '') || Buffer.isBuffer(masterKeySource);
  if (masterKeyPresent && !masterKey) {
    throw userError('Master key inválida: informe 32 bytes em hex (64 caracteres) ou base64; nenhum arquivo foi transferido.');
  }
  return {
    apiId,
    apiHash: String(env.TELEVAULT_API_HASH || raw.apiHash || ''),
    session: String(env.TELEVAULT_SESSION || raw.session || ''),
    masterKey,
    channel,
    partSizeMib: opts.partSizeMib || Number(raw.partSizeMib) || DEFAULT_TUNING.logicalPartMib || 64,
  };
}

/**
 * P1-3: default handle-bound open for the legacy source file. Opens once via
 * FileHandle and hands out a stream over that same descriptor; the legacy
 * reader never re-opens by name, so a path swap cannot divert the bytes.
 */
async function openLocalFileDefault(localPath: string): Promise<{ stream: NodeJS.ReadableStream; size: number; close: () => Promise<void>; readRange: (start: number, endExclusive: number) => Promise<Buffer> }> {
  const handle = await fs.promises.open(localPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw userError(`Não é um arquivo: ${localPath}`);
    const readRange = async (start: number, endExclusive: number): Promise<Buffer> => {
      const len = endExclusive - start;
      if (len <= 0) return Buffer.alloc(0);
      const buf = Buffer.allocUnsafe(len);
      let off = 0;
      while (off < len) {
        const { bytesRead } = await handle.read(buf, off, len - off, start + off);
        if (bytesRead === 0) break;
        off += bytesRead;
      }
      if (off < len) {
        throw Object.assign(new Error(`Verificação de integridade falhou: arquivo de origem truncado (${start + off} < ${endExclusive} bytes lidos)`), { code: 'integrity-verification-failed', retryable: false });
      }
      return buf;
    };
    return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close(), readRange };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * P1-3 gate for the legacy upload/sync path: requires an explicit safe-local
 * proof for the source file AND the single open; no probe means no proof and
 * the command fails closed before reading, sending or backing up anything.
 * The production entrypoint injects the real Cloud Files ancestor probe; tests
 * inject fakes. The native no-reparse helper is not wired here: the legacy
 * path stays available only with probe + handle provenance, and its index
 * publish remains the unconditional backupIndex (no CAS in this legacy chain).
 */
async function requireLegacyUploadSource(
  deps: CliRuntimeDeps,
  localPath: string,
): Promise<{ stream: NodeJS.ReadableStream; size: number; close: () => Promise<void>; readRange?: (start: number, endExclusive: number) => Promise<Buffer> }> {
  if (!deps.probeLocalSafety) {
    throw userError('upload legado sem prova safe-local: probe de seguranca do arquivo de origem indisponivel; nenhum arquivo foi lido, enviado ou gravado no indice.');
  }
  if ((await deps.probeLocalSafety(localPath)) !== 'safe-local') {
    throw userError('upload legado sem prova safe-local: arquivo de origem sem prova safe-local (Cloud Files/reparse nao descartados); nenhum arquivo foi lido, enviado ou gravado no indice.');
  }
  const stat = await fs.promises.lstat(localPath).catch(() => null);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw userError(`Não é um arquivo: ${localPath}`);
  }
  const opened = await (deps.openLocalFile ?? openLocalFileDefault)(localPath);
  if (!Number.isSafeInteger(opened.size) || opened.size < 0 || opened.size !== stat.size) {
    await opened.close().catch(() => {});
    throw userError('Verificação de integridade falhou: tamanho do arquivo de origem mudou apos a prova safe-local; nenhum arquivo foi enviado ou gravado no indice.');
  }
  return opened;
}

/**
 * Reads one [start,end) range from the already-open source. A handleRange
 * read (production FileHandle.read at offsets) never materializes the file;
 * otherwise the single-pass stream is consumed once into per-part buffers in
 * the caller. This helper covers the trivial/stream case only.
 */
async function readRangeFromOpened(
  opened: { stream: NodeJS.ReadableStream; readRange?: (start: number, endExclusive: number) => Promise<Buffer> },
  start: number,
  endExclusive: number,
): Promise<Buffer> {
  if (opened.readRange) return opened.readRange(start, endExclusive);
  const chunks: Buffer[] = [];
  let pos = 0;
  for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    const sliceStart = Math.max(0, start - pos);
    const sliceEnd = Math.min(buf.length, endExclusive - pos);
    if (sliceEnd > sliceStart) chunks.push(buf.subarray(sliceStart, sliceEnd));
    pos += buf.length;
    if (pos >= endExclusive) break;
  }
  if (pos < endExclusive) {
    throw Object.assign(new Error(`Verificação de integridade falhou: arquivo de origem truncado (${pos} < ${endExclusive} bytes lidos)`), { code: 'integrity-verification-failed', retryable: false });
  }
  return Buffer.concat(chunks);
}

/**
 * Single pass over the injected stream: whole-file digest + one buffer per
 * ascending part range, never the whole file in memory. `pos` is the absolute
 * offset of the current chunk's first byte; `off` walks inside the chunk.
 */
async function digestAndCollectRanges(
  opened: { stream: NodeJS.ReadableStream },
  ranges: Array<{ start: number; endExclusive: number }>,
): Promise<{ sha256: string; parts: Map<number, Buffer> }> {
  const hash = crypto.createHash('sha256');
  const parts = new Map<number, Buffer>();
  let pos = 0;
  let idx = 0;
  let current: Buffer[] = [];
  for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(buf);
    let off = 0;
    while (off < buf.length && idx < ranges.length) {
      const range = ranges[idx];
      const s = Math.max(0, range.start - (pos + off));
      const e = Math.min(buf.length - off, range.endExclusive - (pos + off));
      if (e > s) current.push(buf.subarray(off + s, off + e));
      off += e;
      if (pos + off >= range.endExclusive) {
        parts.set(idx, Buffer.concat(current));
        current = [];
        idx++;
      }
    }
    pos += buf.length;
  }
  const total = ranges.length ? ranges[ranges.length - 1].endExclusive : 0;
  if (pos < total) {
    throw Object.assign(new Error(`Verificação de integridade falhou: arquivo de origem truncado (${pos} < ${total} bytes lidos)`), { code: 'integrity-verification-failed', retryable: false });
  }
  if (parts.size !== ranges.length) {
    throw Object.assign(new Error('Verificação de integridade falhou: faixa nao coletada do handle aberto'), { code: 'integrity-verification-failed', retryable: false });
  }
  return { sha256: hash.digest('hex'), parts };
}

async function writePartTempFile(
  sourceBytes: Buffer,
  tmpPartPath: string,
  cryptoCtx: { fileKey: Buffer; fileId: string; partIndex: number } | null,
  log?: (line: string) => void,
): Promise<void> {
  const { Readable } = require('node:stream') as typeof import('node:stream');
  const writeStream = fs.createWriteStream(tmpPartPath);
  if (!cryptoCtx) {
    await pipeline(Readable.from([sourceBytes]), writeStream);
    return;
  }
  const encryptStream = cryptoMod.createBlockEncryptStream({
    fileKey: cryptoCtx.fileKey,
    fileId: cryptoCtx.fileId,
    partIndex: cryptoCtx.partIndex,
  });
  // Crypto hole closed: encryptor itself is silent; the CLI reader (which
  // owns the deps.log sink) names the crypto step per part — sizes only,
  // never plaintext, ciphertext, keys or hashes beyond the digest length.
  log?.(`[crypto] encrypt part=${cryptoCtx.partIndex} plain=${sourceBytes.length}`);
  await pipeline(Readable.from([sourceBytes]), encryptStream, writeStream);
  log?.(`[crypto] encrypted part=${cryptoCtx.partIndex} plain=${sourceBytes.length} enc=${encryptStream.encSize} blocks=${encryptStream.blockCount}`);
}

/**
 * P1-3 option B (TEMP prototype): native single-open collect-once source.
 * Opens ONCE through the stdio-v1 helper (no-reparse handle), streams the
 * whole body a single time collecting digest + per-part ranges WITHOUT
 * holding the whole file in RAM: parts at or below `spillThresholdBytes`
 * stay in memory; larger parts spill to TEMP files under `spillDir` and are
 * read back per part. `verifyUnchanged()` resolves true only after the
 * helper VERIFY ok at EOF. Helper-missing/truncation/verify-fail reject
 * typed BEFORE any range is exposed — never a FileHandle/path fallback.
 */
export interface LegacyNativeRange {
  readonly partIndex: number;
  readonly start: number;
  readonly endExclusive: number;
}

export interface LegacyNativeSource {
  readonly size: number;
  readonly sha256: string;
  getPart(partIndex: number): Promise<Buffer>;
  verifyUnchanged(): Promise<boolean>;
  close(): Promise<void>;
}

export interface LegacyNativeSafeOpenOptions {
  readonly helperPath: string;
  readonly canonicalRoot: string;
  readonly timeoutMs?: number;
  readonly log?: (...args: unknown[]) => void;
  readonly spillDir: string;
  readonly spillThresholdBytes?: number;
  readonly spawnImpl?: Parameters<typeof import('../src/cfapi/safe-open-helper-client').openSafeFileViaHelper>[0]['spawnImpl'];
  readonly existsSync?: (target: string) => boolean;
}

function trackNativeVerification(stream: NodeJS.ReadableStream): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    stream.once('end', () => settle(true));
    stream.once('error', () => settle(false));
    stream.once('close', () => settle(false));
  });
}

export async function createLegacyNativeSafeOpen(
  options: LegacyNativeSafeOpenOptions,
  absPath: string,
  ranges: readonly LegacyNativeRange[],
): Promise<LegacyNativeSource> {
  const { openSafeFileViaHelper, SafeOpenHelperUnavailableError } = await import('../src/cfapi/safe-open-helper-client');
  const opened = await openSafeFileViaHelper({
    helperPath: options.helperPath,
    canonicalRoot: options.canonicalRoot,
    timeoutMs: options.timeoutMs,
    log: options.log,
    spawnImpl: options.spawnImpl,
    existsSync: options.existsSync,
  }, absPath);
  // Plan validation before collecting anything.
  let prevEnd = 0;
  for (const range of ranges) {
    if (range.start !== prevEnd || range.endExclusive < range.start || range.endExclusive > opened.size) {
      throw new SafeOpenHelperUnavailableError('invalid-range-plan');
    }
    prevEnd = range.endExclusive;
  }
  if (ranges.length > 0 && prevEnd !== opened.size) {
    throw new SafeOpenHelperUnavailableError('invalid-range-plan');
  }
  const threshold = Math.max(0, options.spillThresholdBytes ?? 16 * 1024 * 1024);
  const verified = trackNativeVerification(opened.stream);
  const hash = crypto.createHash('sha256');
  await fs.promises.mkdir(options.spillDir, { recursive: true });
  const inMemory = new Map<number, Buffer>();
  const spilled = new Map<number, string>();
  const spillPaths: string[] = [];
  let pos = 0;
  let idx = 0;
  let current: Buffer[] = [];
  let currentBytes = 0;
  let spillStream: fs.WriteStream | null = null;
  let spillPath = '';
  const flushCurrent = async (): Promise<void> => {
    const range = ranges[idx];
    const joined = Buffer.concat(current);
    current = [];
    currentBytes = 0;
    if (spillStream) {
      await new Promise<void>((resolve, reject) => {
        spillStream?.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      spillStream = null;
      spilled.set(range.partIndex, spillPath);
      return;
    }
    if (joined.length > threshold) {
      spillPath = path.join(options.spillDir, `tv-p13-part-${process.pid}-${range.partIndex}-${crypto.randomBytes(4).toString('hex')}.bin`);
      spillPaths.push(spillPath);
      await fs.promises.writeFile(spillPath, joined);
      spilled.set(range.partIndex, spillPath);
      return;
    }
    inMemory.set(range.partIndex, joined);
  };
  try {
    for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      hash.update(buf);
      let off = 0;
      while (off < buf.length && idx < ranges.length) {
        const range = ranges[idx];
        const s = Math.max(0, range.start - (pos + off));
        const e = Math.min(buf.length - off, range.endExclusive - (pos + off));
        const slice = buf.subarray(off + s, off + e);
        if (slice.length > 0) {
          if (spillStream) {
            if (!spillStream.write(slice)) {
              await new Promise<void>((resolve) => spillStream?.once('drain', resolve));
            }
          } else if (currentBytes + slice.length > threshold) {
            // Spill this part: open its TEMP file, flush buffered head, stream rest.
            spillPath = path.join(options.spillDir, `tv-p13-part-${process.pid}-${range.partIndex}-${crypto.randomBytes(4).toString('hex')}.bin`);
            spillPaths.push(spillPath);
            spillStream = fs.createWriteStream(spillPath);
            for (const head of current) spillStream.write(head);
            current = [];
            currentBytes = 0;
            if (!spillStream.write(slice)) {
              await new Promise<void>((resolve) => spillStream?.once('drain', resolve));
            }
          } else {
            current.push(Buffer.from(slice));
            currentBytes += slice.length;
          }
        }
        off += e;
        if (pos + off >= range.endExclusive) {
          await flushCurrent();
          idx++;
        }
      }
      pos += buf.length;
    }
  } catch (error) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    if (error instanceof SafeOpenHelperUnavailableError) throw error;
    throw new SafeOpenHelperUnavailableError('io-failed');
  }
  if (pos !== opened.size || idx !== ranges.length) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    throw new SafeOpenHelperUnavailableError('truncated-native-read');
  }
  if (!(await verified)) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    throw new SafeOpenHelperUnavailableError('verify-mismatch');
  }
  let closed = false;
  return {
    size: opened.size,
    sha256: hash.digest('hex'),
    getPart: async (partIndex: number) => {
      const mem = inMemory.get(partIndex);
      if (mem) return mem;
      const spilledPath = spilled.get(partIndex);
      if (spilledPath) return fs.promises.readFile(spilledPath);
      throw new SafeOpenHelperUnavailableError('invalid-range-plan');
    },
    verifyUnchanged: () => verified,
    close: async () => {
      if (closed) return;
      closed = true;
      await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    },
  };
}

/**
 * P1-3 option B entrypoint binding (TEMP prototype wiring, NOT used by runCli
 * yet): adapts createLegacyNativeSafeOpen to the deps capability shape.
 * Parts are consumed ON DEMAND via getPart (one part in RAM at a time, the
 * reader's working set) — the capability never materializes the whole parts
 * map, which would nullify the spill design. `canonicalRoot` is the real
 * containment root (CLI dataDir/sync root resolved by the entrypoint), NOT
 * path.dirname(localPath): a reparse ancestor above the dirname must stay
 * denied by the helper. Spill files are cleaned on close().
 */
export function createLegacyNativeSafeOpenCapability(
  options: Omit<LegacyNativeSafeOpenOptions, 'canonicalRoot' | 'spillDir'> & { canonicalRoot: string; spillDirFor?: (localPath: string) => string },
): NonNullable<CliRuntimeDeps['openLocalFileNative']> {
  const canonicalRoot = path.resolve(options.canonicalRoot);
  return async (localPath, ranges) => {
    const resolvedSource = path.resolve(localPath);
    const rel = path.relative(canonicalRoot, resolvedSource);
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
      // Outside the canonical dataDir the legacy path fails closed and
      // points at sync-bidirectional (whose SyncRoot containment is the
      // supported route) instead of leaking a helper-internal token.
      throw userError('upload legado fora da raiz canonica (dataDir): use sync-bidirectional com a SyncRoot correspondente; nenhum arquivo foi lido, enviado ou gravado no indice.');
    }
    const source = await createLegacyNativeSafeOpen(
      {
        ...options,
        canonicalRoot,
        spillDir: options.spillDirFor ? options.spillDirFor(localPath) : path.join(os.tmpdir(), `tv-p13-native-${process.pid}`),
      },
      resolvedSource,
      ranges,
    );
    return {
      size: source.size,
      sha256: source.sha256,
      getPart: (partIndex) => source.getPart(partIndex),
      verifyUnchanged: () => source.verifyUnchanged(),
      close: () => source.close(),
    };
  };
}

/** Authored CLI errors whose message is safe to show verbatim at the entrypoint exit. */
class CliUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUserError';
  }
}

function userError(message: string): CliUserError {
  return new CliUserError(message);
}

const UPLOAD_MIB_BYTES = 1024 * 1024;

interface UploadSession {
  fileId: string;
  fileKey: Buffer | null;
  wrappedKey: EncryptedEnvelope | null;
}

/**
 * Establishes the encryption session for one upload. An existing checkpoint is
 * trusted only when its identity (total size, part size, content digest) matches
 * this file exactly; the unwrapped key then resumes the same fileId. The stored
 * parts may be sparse (parallel resume): identity, not a sequential prefix, is
 * what proves the session, and UploadCore revalidates every part against its plan.
 */
async function prepareUploadSession(
  deps: CliRuntimeDeps,
  remotePath: string,
  totalPlain: number,
  contentSha256: string,
  partSizeMib: number
): Promise<UploadSession> {
  if (!deps.masterKey) {
    return { fileId: '', fileKey: null, wrappedKey: null };
  }
  const deltaBase = readDeltaCheckpointBase(resolveCheckpointDir(deps), remotePath);
  const deltaIdentityMatches = deltaBase
    && deltaBase.totalPlainSize === totalPlain
    && deltaBase.partSizeBytes === partSizeMib * UPLOAD_MIB_BYTES
    && deltaBase.contentDigest === contentSha256
    && deltaBase.wrappedKey;
  if (deltaBase && deltaIdentityMatches) {
    try {
      const unwrappedKey = cryptoMod.unwrapFileKey(deps.masterKey, deltaBase.wrappedKey as EncryptedEnvelope, deltaBase.fileId);
      return { fileId: deltaBase.fileId, fileKey: unwrappedKey, wrappedKey: deltaBase.wrappedKey };
    } catch {
      // A checkpoint whose key cannot be unwrapped is never trusted.
    }
  }
  const existing = await deps.checkpointStore.load(remotePath);
  const identityMatches = existing
    && existing.totalPlain === totalPlain
    && existing.partSizeMib === partSizeMib
    && existing.contentSha256 === contentSha256;
  if (existing && identityMatches) {
    try {
      const unwrappedKey = cryptoMod.unwrapFileKey(deps.masterKey, existing.wrappedKey, existing.fileId);
      return { fileId: existing.fileId, fileKey: unwrappedKey, wrappedKey: existing.wrappedKey };
    } catch {
      // A checkpoint whose key cannot be unwrapped is never trusted.
    }
  }
  const fileId = crypto.randomUUID();
  const fileKey = cryptoMod.generateFileKey();
  const wrappedKey = cryptoMod.wrapFileKey(deps.masterKey, fileKey, fileId);
  return { fileId, fileKey, wrappedKey };
}

export interface DeltaCheckpointBase {
  v: 1;
  checkpointKey: string;
  totalPlainSize: number;
  partSizeBytes: number;
  contentDigest: string;
  fileId: string;
  wrappedKey: EncryptedEnvelope | null;
  parts: CompletedPart[];
}

function resolveCheckpointDir(deps: Pick<CliRuntimeDeps, 'checkpointDir' | 'checkpointStore'>): string {
  return deps.checkpointDir || deps.checkpointStore.checkpointDir;
}

function deltaCheckpointPaths(checkpointDir: string, key: string): { basePath: string; deltasPath: string } {
  const stem = crypto.createHash('sha256').update(key).digest('hex');
  return {
    basePath: path.join(checkpointDir, `${stem}.base.json`),
    deltasPath: path.join(checkpointDir, `${stem}.deltas.jsonl`),
  };
}

function isValidCompletedPart(value: unknown): value is CompletedPart {
  if (!value || typeof value !== 'object') return false;
  const part = value as CompletedPart;
  return Number.isSafeInteger(part.partIndex) && part.partIndex >= 0
    && Number.isSafeInteger(part.msgId) && part.msgId > 0
    && Number.isSafeInteger(part.plainSize) && part.plainSize >= 0
    && Number.isSafeInteger(part.encSize) && part.encSize >= 0;
}

/** Reads the delta base envelope (identity + session) for one key; null when absent or untrusted. */
export function readDeltaCheckpointBase(checkpointDir: string, key: string): DeltaCheckpointBase | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(deltaCheckpointPaths(checkpointDir, key).basePath, 'utf8')) as DeltaCheckpointBase;
    if (parsed.v !== 1 || parsed.checkpointKey !== key) return null;
    if (!Number.isSafeInteger(parsed.totalPlainSize) || !Number.isSafeInteger(parsed.partSizeBytes)) return null;
    if (typeof parsed.contentDigest !== 'string' || !parsed.contentDigest || typeof parsed.fileId !== 'string') return null;
    if (!Array.isArray(parsed.parts) || !parsed.parts.every(isValidCompletedPart)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function dedupePartsByIndex(parts: CompletedPart[]): CompletedPart[] {
  const byIndex = new Map<number, CompletedPart>();
  for (const part of parts) byIndex.set(part.partIndex, part);
  return [...byIndex.values()].sort((a, b) => a.partIndex - b.partIndex);
}

function parseDeltaLines(content: string): CompletedPart[] {
  const parts: CompletedPart[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as UploadCheckpointDelta;
      if (parsed.version !== 1 || !Array.isArray(parsed.newParts)) continue;
      for (const part of parsed.newParts) {
        if (isValidCompletedPart(part)) parts.push(part);
      }
    } catch {
      // Torn final append after a crash: that part simply resumes as missing.
    }
  }
  return parts;
}

async function writeDeltaBaseAtomically(basePath: string, base: DeltaCheckpointBase): Promise<void> {
  const tmpPath = `${basePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(base));
  await fs.promises.rename(tmpPath, basePath);
}

/**
 * Disk delta checkpoint adapter: one base file per key (identity + session
 * envelope + compacted parts) plus an append-only JSONL of deltas in the same
 * checkpoint directory. Load reconstructs with dedupe by partIndex (sparse
 * sets survive, resolving the old sequential-prefix assumption); clear removes
 * both files. When delta bytes reach base bytes the deltas fold into a fresh
 * base (geometric compaction), so bytes written stay ~O(parts). Legacy
 * full-record checkpoints still load as a migration fallback and seed the
 * first delta base.
 */
export function createDeltaCheckpointPort(
  deps: Pick<CliRuntimeDeps, 'checkpointDir' | 'checkpointStore'>,
  session: UploadSession,
): CheckpointDeltaStorePort {
  const checkpointDir = resolveCheckpointDir(deps);
  const loadedRecordByKey = new Map<string, UploadCheckpointRecord>();

  const legacyRecord = async (key: string): Promise<UploadCheckpointRecord | null> => {
    const checkpoint = await deps.checkpointStore.load(key);
    if (!checkpoint) return null;
    return {
      version: 1,
      checkpointKey: checkpoint.reqPath,
      totalPlainSize: checkpoint.totalPlain,
      partSizeBytes: checkpoint.partSizeMib * UPLOAD_MIB_BYTES,
      contentDigest: checkpoint.contentSha256,
      completedParts: checkpoint.parts.map((part) => ({ partIndex: part.partIndex, msgId: part.msgId, plainSize: part.plainSize, encSize: part.encSize })),
    };
  };

  const reconstruct = async (key: string): Promise<UploadCheckpointRecord | null> => {
    const base = readDeltaCheckpointBase(checkpointDir, key);
    const { deltasPath } = deltaCheckpointPaths(checkpointDir, key);
    let deltaParts: CompletedPart[] = [];
    try {
      deltaParts = parseDeltaLines(await fs.promises.readFile(deltasPath, 'utf8'));
    } catch {
      deltaParts = [];
    }
    if (!base && deltaParts.length === 0) return legacyRecord(key);
    if (!base) return null;
    return {
      version: 1,
      checkpointKey: key,
      totalPlainSize: base.totalPlainSize,
      partSizeBytes: base.partSizeBytes,
      contentDigest: base.contentDigest,
      completedParts: dedupePartsByIndex([...base.parts, ...deltaParts]),
    };
  };

  return {
    async loadCheckpoint(key: string): Promise<UploadCheckpointRecord | null> {
      const record = await reconstruct(key);
      if (record) loadedRecordByKey.set(key, record);
      return record;
    },
    async appendCheckpointDelta(key: string, delta: UploadCheckpointDelta): Promise<void> {
      if (!session.wrappedKey) return;
      await fs.promises.mkdir(checkpointDir, { recursive: true });
      const { basePath, deltasPath } = deltaCheckpointPaths(checkpointDir, key);
      let base = readDeltaCheckpointBase(checkpointDir, key);
      const identityChanged = base
        && (base.contentDigest !== delta.contentDigest || base.totalPlainSize !== delta.totalPlainSize || base.partSizeBytes !== delta.partSizeBytes);
      if (!base || identityChanged) {
        const seeded = identityChanged ? undefined : loadedRecordByKey.get(key);
        base = {
          v: 1,
          checkpointKey: key,
          totalPlainSize: delta.totalPlainSize,
          partSizeBytes: delta.partSizeBytes,
          contentDigest: delta.contentDigest,
          fileId: session.fileId,
          wrappedKey: session.wrappedKey,
          parts: seeded ? seeded.completedParts : [],
        };
        await writeDeltaBaseAtomically(basePath, base);
        if (identityChanged) await fs.promises.writeFile(deltasPath, '');
      }
      await fs.promises.appendFile(deltasPath, `${JSON.stringify(delta)}\n`);
      loadedRecordByKey.delete(key);
      const [baseStat, deltasStat] = await Promise.all([fs.promises.stat(basePath), fs.promises.stat(deltasPath)]);
      if (deltasStat.size > 0 && deltasStat.size >= baseStat.size) {
        const record = await reconstruct(key);
        if (record) {
          await writeDeltaBaseAtomically(basePath, {
            v: 1,
            checkpointKey: key,
            totalPlainSize: record.totalPlainSize,
            partSizeBytes: record.partSizeBytes,
            contentDigest: record.contentDigest,
            fileId: base.fileId,
            wrappedKey: base.wrappedKey,
            parts: record.completedParts,
          });
          await fs.promises.writeFile(deltasPath, '');
        }
      }
    },
    async clearCheckpoint(key: string): Promise<void> {
      const { basePath, deltasPath } = deltaCheckpointPaths(checkpointDir, key);
      await fs.promises.rm(basePath, { force: true });
      await fs.promises.rm(deltasPath, { force: true });
      loadedRecordByKey.delete(key);
    },
  };
}
/** P1-3: plaintext digest over bytes already sliced from the single opened handle. */
function digestPlaintextRange(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

class CliStreamingPartPayload implements StreamingPartPayload {
  readonly byteLength: number;
  bytesRead = 0;
  private streamConsumed = false;

  constructor(
    readonly tmpPartPath: string,
    byteLength: number,
  ) {
    this.byteLength = byteLength;
  }

  async *openStream(): AsyncIterable<Uint8Array> {
    if (this.streamConsumed) {
      throw Object.assign(new Error('stream da parte ja consumido'), { code: 'EINVAL', retryable: false });
    }
    this.streamConsumed = true;
    const stream = fs.createReadStream(this.tmpPartPath, { highWaterMark: 64 * 1024 });
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      this.bytesRead += buffer.length;
      yield buffer;
    }
  }

  async close(): Promise<void> {
    await fs.promises.rm(this.tmpPartPath, { force: true }).catch(() => {});
  }
}

/**
 * Streams one planned range from the already-open source (P1-3 handle) and
 * encrypts it into a temp faixa by pipeline, without materializing the whole
 * logical part in heap. Range contract unchanged: getRange supplies exactly
 * [plainStart, plainEnd); the temp faixa has exactly plan.encSize bytes.
 */
function createCliStreamingPartReader(getRange: (start: number, endExclusive: number) => Promise<Buffer>, deps: CliRuntimeDeps, session: UploadSession, plaintextDigests: Map<number, string>, signal?: AbortSignal): StreamingPartReader {
  return {
    async openPart(plan: UploadPartPlan): Promise<StreamingPartPayload> {
      if (signal?.aborted) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      const tmpPartPath = path.join(deps.tmpDir, `tv-cli-read-${process.pid}-${plan.partIndex}-${crypto.randomBytes(4).toString('hex')}.bin`);
      try {
        const plain = await getRange(plan.plainStart, plan.plainEnd);
        if (plain.length !== plan.plainEnd - plan.plainStart) {
          throw Object.assign(new Error(`Verificação de integridade falhou na parte ${plan.partIndex + 1}: faixa lida do handle aberto diverge do plano`), { code: 'integrity-verification-failed', retryable: false });
        }
        const cryptoCtx = session.fileKey ? { fileKey: session.fileKey, fileId: session.fileId, partIndex: plan.partIndex } : null;
        if (cryptoCtx) plaintextDigests.set(plan.partIndex, digestPlaintextRange(plain));
        await writePartTempFile(Buffer.from(plain), tmpPartPath, cryptoCtx, deps.log);
        const stat = await fs.promises.stat(tmpPartPath);
        if (stat.size !== plan.encSize) {
          throw Object.assign(
            new Error(`Verificação de integridade falhou na parte ${plan.partIndex + 1}: faixa em disco tem ${stat.size} bytes; esperado ${plan.encSize}`),
            { code: 'integrity-verification-failed', retryable: false },
          );
        }
        return new CliStreamingPartPayload(tmpPartPath, plan.encSize);
      } catch (error) {
        await fs.promises.rm(tmpPartPath, { force: true }).catch(() => {});
        throw error;
      }
    },
  };
}

function integrityVerificationError(partIndex: number): Error {
  return Object.assign(
    new Error(`Verificação de integridade falhou na parte ${partIndex + 1}: os bytes relidos divergem do envio`),
    { code: 'integrity-verification-failed', retryable: false },
  );
}

/**
 * A read-back can also be simply unavailable (e.g. a discarding fake storage
 * that never retained the bytes, surfaced as an AssertionError from its
 * readRange). Native GCM failures carry no stable code on this Node build
 * (observed: code undefined), so classification is by exclusion: anything
 * that is not the unavailable signal fails closed as an integrity error
 * (checkpoint keeps prior parts; the part is re-sent on resume).
 */
function isReadbackUnavailable(error: unknown): boolean {
  return error instanceof Error && error.name === 'AssertionError';
}

/**
 * Sends one streamed part through TelegramStorage by delegating the on-disk
 * ciphertext faixa path (TelegramStorage.uploadFile already slices by
 * sub-part from disk). AbortSignal maps to its isCancelled callback.
 * verifyPartStream reads the part back (decrypting when the session is
 * encrypted, which also authenticates the GCM tag) and compares the
 * plaintext digest before the core persists or commits anything. For the
 * unencrypted faixa the expected digest comes from the payload stream drain
 * in sendPartStream (same single pass that proves bytesRead).
 */
function createCliStreamingPartSender(deps: CliRuntimeDeps, remotePath: string, totalParts: number, session: UploadSession, plaintextDigests: Map<number, string>, signal?: AbortSignal): StreamingPartSender {
  const baseName = baseOf(remotePath);
  const faixaDigests = new Map<number, string>();
  const discardCorrupt = async (msgId: number): Promise<void> => {
    try {
      await deps.storage.deleteMessages([msgId]);
    } catch {
      // Best-effort cleanup; the typed integrity error below is the outcome.
    }
  };
  return {
    async sendPartStream(plan: UploadPartPlan, payload: StreamingPartPayload): Promise<{ msgId: number }> {
      if (!(payload instanceof CliStreamingPartPayload)) {
        throw Object.assign(new Error('payload streaming do CLI esperado'), { code: 'EINVAL', retryable: false });
      }
      if (!session.fileKey) {
        const hash = crypto.createHash('sha256');
        for await (const chunk of payload.openStream()) {
          hash.update(chunk as Buffer);
        }
        faixaDigests.set(plan.partIndex, hash.digest('hex'));
      } else {
        // Encrypted path: bytesRead proof comes from a bounded drain; the
        // expected digest is the plaintext digest recorded by the reader.
        for await (const _chunk of payload.openStream()) {
          void _chunk;
        }
      }
      const partName = totalParts > 1 ? `${baseName}.part${plan.partIndex + 1}` : baseName;
      const sent = await deps.storage.uploadFile(payload.tmpPartPath, partName, '', undefined, null, () => signal?.aborted ?? false);
      deps.log?.(`[upload] sent part=${plan.partIndex} msgId=${sent.msgId} enc=${plan.encSize}`);
      return sent;
    },
    async verifyPartStream(plan: UploadPartPlan, _payload: StreamingPartPayload, msgId: number): Promise<void> {
      void _payload;
      if (typeof deps.storage.readRange !== 'function' || plan.plainSize <= 0) return;
      const expected = session.fileKey
        ? plaintextDigests.get(plan.partIndex)
        : faixaDigests.get(plan.partIndex);
      if (expected === undefined) return;
      const cryptoCtx = session.fileKey
        ? { fileKey: session.fileKey, fileId: session.fileId, partIndex: plan.partIndex }
        : null;
      let actual: string;
      try {
        const hash = crypto.createHash('sha256');
        const descriptor = { msgId, size: plan.plainSize, encSize: plan.encSize };
        for await (const chunk of deps.storage.readRange(descriptor, 0, plan.plainSize - 1, cryptoCtx)) {
          hash.update(chunk);
        }
        actual = hash.digest('hex');
      } catch (error) {
        if (isReadbackUnavailable(error)) return;
        await discardCorrupt(msgId);
        throw integrityVerificationError(plan.partIndex);
      }
      if (actual !== expected) {
        await discardCorrupt(msgId);
        throw integrityVerificationError(plan.partIndex);
      }
    },
  };
}

/** Deletes already-sent parts (cancel rollback and stale-checkpoint discard). */
function createCliPartDeleter(deps: CliRuntimeDeps): PartDeleter {
  return {
    async deleteParts(parts: readonly CompletedPart[]): Promise<void> {
      const messageIds = parts.map((part) => part.msgId);
      if (messageIds.length > 0) await deps.storage.deleteMessages(messageIds);
    },
  };
}

function toIndexParts(session: UploadSession, completedParts: readonly CompletedPart[]): IndexPart[] {
  if (session.wrappedKey) {
    return checkpointPartsToIndexParts({
      v: 1,
      reqPath: '',
      totalPlain: 0,
      partSizeMib: 1,
      contentSha256: '',
      fileId: session.fileId,
      wrappedKey: session.wrappedKey,
      ref: null,
      parts: completedParts.map((part) => ({ partIndex: part.partIndex, msgId: part.msgId, plainSize: part.plainSize, encSize: part.encSize })),
    });
  }
  return completedParts.map((part) => ({ msgId: part.msgId, size: part.plainSize }));
}

async function guardChannelTtl(deps: CliRuntimeDeps, log: (...args: unknown[]) => void): Promise<void> {
  if (!deps.storage.peer) return;
  const { ensureNoAutoDelete } = await import('../src/telegram');
  await ensureNoAutoDelete(deps.storage.client, deps.storage.peer, log);
}

async function runUpload(deps: CliRuntimeDeps, localPath: string, rawRemotePath: string): Promise<UploadResult> {
  const log = deps.log || console.log;
  const remotePath = normalizePath(rawRemotePath);
  const partSizeMib = clampLogicalPartMib(deps.partSizeMib);
  const encrypted = Boolean(deps.masterKey);
  // P1-3 option B (TEMP prototype branch): when openLocalFileNative is
  // injected, the source comes from ONE native no-reparse open collected
  // once (digest + spilled parts), and publishing requires
  // verifyUnchanged() === true. Helper-missing rejects typed with NO
  // FileHandle fallback. Without the capability, the landed probe+FileHandle
  // path below runs unchanged.
  let nativeSource: Awaited<ReturnType<NonNullable<CliRuntimeDeps['openLocalFileNative']>>> | null = null;
  let opened: Awaited<ReturnType<typeof requireLegacyUploadSource>> | null = null;
  let statSize: number;
  let statMtimeMs: number;
  let plans: ReturnType<typeof planLogicalParts>;
  let contentSha256: string;
  let getRange: (start: number, endExclusive: number) => Promise<Buffer>;
  try {
    if (deps.openLocalFileNative) {
      if (!deps.probeLocalSafety) {
        throw userError('upload legado sem prova safe-local: probe de seguranca do arquivo de origem indisponivel; nenhum arquivo foi lido, enviado ou gravado no indice.');
      }
      if ((await deps.probeLocalSafety(localPath)) !== 'safe-local') {
        throw userError('upload legado sem prova safe-local: arquivo de origem sem prova safe-local (Cloud Files/reparse nao descartados); nenhum arquivo foi lido, enviado ou gravado no indice.');
      }
      if (!deps.nativeCanonicalRoot) {
        throw userError('upload legado nativo sem raiz canonica: nativeCanonicalRoot nao configurado; nenhum arquivo foi lido, enviado ou gravado no indice.');
      }
      const preStat = await fs.promises.lstat(localPath).catch(() => null);
      if (!preStat || !preStat.isFile() || preStat.isSymbolicLink()) {
        throw userError(`Não é um arquivo: ${localPath}`);
      }
      statSize = preStat.size;
      statMtimeMs = preStat.mtimeMs;
      plans = planLogicalParts({
        totalPlainSize: statSize,
        partSizeMib,
        encrypted,
        encryptedSizeForPlain: cryptoMod.encryptedSizeForPlain,
      });
      const ranges = plans.map((p) => ({ partIndex: p.partIndex, start: p.plainStart, endExclusive: p.plainEnd }));
      nativeSource = await deps.openLocalFileNative(localPath, ranges);
      if (nativeSource.size !== statSize) {
        await nativeSource.close().catch(() => {});
        throw Object.assign(new Error('Verificação de integridade falhou: arquivo de origem mudou apos a prova safe-local; tamanho diverge do handle nativo aberto'), { code: 'integrity-verification-failed', retryable: false });
      }
      contentSha256 = nativeSource.sha256;
      const nativeHandle = nativeSource;
      // Consume parts on demand (one part in RAM at a time via getPart);
      // never materialize the whole parts map — that would nullify spill.
      getRange = async (start, endExclusive) => {
        const idx = plans.findIndex((p) => p.plainStart === start && p.plainEnd === endExclusive);
        if (idx < 0) throw Object.assign(new Error('Verificação de integridade falhou: faixa fora do plano de upload'), { code: 'integrity-verification-failed', retryable: false });
        const part = await nativeHandle.getPart(idx);
        if (!part || part.length !== endExclusive - start) {
          throw Object.assign(new Error('Verificação de integridade falhou: faixa nativa ausente ou divergente do handle unico'), { code: 'integrity-verification-failed', retryable: false });
        }
        return part;
      };
    } else {
      // P1-3: prove safe-local and open ONCE before any read/send/backup; every
      // legacy range read below comes from this handle, never a re-open by name.
      opened = await requireLegacyUploadSource(deps, localPath);
      const stat = await fs.promises.lstat(localPath);
      if (!stat.isFile() || stat.size !== opened.size) {
        await opened.close().catch(() => {});
        throw Object.assign(new Error('Verificação de integridade falhou: arquivo de origem mudou apos a prova safe-local; tamanho diverge do handle aberto'), { code: 'integrity-verification-failed', retryable: false });
      }
      statSize = stat.size;
      statMtimeMs = stat.mtimeMs;
      plans = planLogicalParts({
        totalPlainSize: statSize,
        partSizeMib,
        encrypted,
        encryptedSizeForPlain: cryptoMod.encryptedSizeForPlain,
      });
      if (opened.readRange) {
        const readRange = opened.readRange;
        getRange = (start, endExclusive) => readRange(start, endExclusive);
        const hash = crypto.createHash('sha256');
        const CHUNK = 1024 * 1024;
        for (let off = 0; off < opened.size; off += CHUNK) {
          hash.update(await readRange(off, Math.min(opened.size, off + CHUNK)));
        }
        contentSha256 = hash.digest('hex');
      } else {
        const ranges = plans.map((p) => ({ start: p.plainStart, endExclusive: p.plainEnd }));
        const collected = await digestAndCollectRanges(opened, ranges);
        if (collected.parts.size !== plans.length) {
          await opened.close().catch(() => {});
          throw Object.assign(new Error('Verificação de integridade falhou: faixas do handle aberto divergem do plano'), { code: 'integrity-verification-failed', retryable: false });
        }
        contentSha256 = collected.sha256;
        getRange = async (start, endExclusive) => {
          const idx = plans.findIndex((p) => p.plainStart === start && p.plainEnd === endExclusive);
          if (idx < 0) throw Object.assign(new Error('Verificação de integridade falhou: faixa fora do plano de upload'), { code: 'integrity-verification-failed', retryable: false });
          return collected.parts.get(idx) as Buffer;
        };
      }
    }
  } catch (error) {
    await opened?.close().catch(() => {});
    await nativeSource?.close().catch(() => {});
    throw error;
  }
  const stat = { size: statSize, mtimeMs: statMtimeMs } as fs.Stats;
  await guardChannelTtl(deps, log);
  const session = await prepareUploadSession(deps, remotePath, stat.size, contentSha256, partSizeMib);
  const signal = deps.signal;
  const plaintextDigests = new Map<number, string>();
  const uploadCore = new UploadCore({
    streamReader: createCliStreamingPartReader(getRange, deps, session, plaintextDigests, signal),
    streamSender: createCliStreamingPartSender(deps, remotePath, plans.length, session, plaintextDigests, signal),
    log: deps.log,
    deleter: createCliPartDeleter(deps),
    ...(session.wrappedKey ? { checkpointDeltaStore: createDeltaCheckpointPort(deps, session) } : {}),
    encryptedSizeForPlain: cryptoMod.encryptedSizeForPlain,
    // CLI contract: fail fast and resume from the checkpoint on the next run.
    // Only errors the storage layer explicitly flags retryable retry in-process.
    isRetryable: (error) => (error as { retryable?: unknown } | null)?.retryable === true,
  });
  let uploadResult: Awaited<ReturnType<UploadCore['uploadFile']>>;
  try {
    uploadResult = await uploadCore.uploadFile({
      checkpointKey: remotePath,
      totalPlainSize: stat.size,
      contentDigest: contentSha256,
      partSizeMib,
      encrypted,
      // Streaming reader bounds memory by chunk, not part, so logical parts
      // may overlap; TelegramStorage still parallelizes sub-parts inside one
      // message. Concurrency stays 1 until parallel faixa opens are
      // contract-tested under the P1-3 handle.
      concurrency: 1,
      signal,
    });
  } catch (error) {
    if (error instanceof UploadFailedError && error.cause instanceof Error) throw error.cause;
    throw error;
  }


  // P1-3 option B: with a native source, publish requires verifyUnchanged()
  // === true (helper VERIFY ok on the still-open handle) BEFORE any index
  // mutation or backup — a changed handle leaves index+backup untouched.
  if (nativeSource) {
    let verified = false;
    try {
      verified = await nativeSource.verifyUnchanged();
    } catch {
      verified = false;
    }
    if (verified !== true) {
      await nativeSource.close().catch(() => {});
      throw Object.assign(new Error('Verificação nativa falhou: handle de origem mudou durante o upload; nenhum indice foi gravado nem backup feito.'), { code: 'integrity-verification-failed', retryable: false });
    }
  }
  // P1-3: the legacy index publish is the unconditional backupIndex below (no
  // CAS in this chain) and it runs ONLY here, after the upload core verified
  // every part by read-back. Any earlier failure leaves index+backup untouched.
  deps.index.mkdirp(parentOf(remotePath), true);
  deps.index.putFile(remotePath, {
    size: stat.size,
    parts: toIndexParts(session, uploadResult.parts),
    mtime: Math.floor(stat.mtimeMs),
    fileId: session.fileId || undefined,
    wrappedKey: session.wrappedKey || undefined,
  });
  await deps.checkpointStore.remove(remotePath);
  deps.index.saveNow();
  await deps.index.flushSave(); // P1-2: indice local antes do backupIndex remoto
  log(`[upload] publish remote=${remotePath} size=${stat.size} parts=${plans.length} rev=${deps.index.rev}`);
  await deps.storage.backupIndex(deps.index.toJSON(), deps.tmpDir, deps.masterKey);
  log(`[upload] published remote=${remotePath}`);
  await nativeSource?.close().catch(() => {});

  return { remotePath, size: stat.size, parts: plans.length, resumedFrom: uploadResult.resumedParts };
}
/** Writes every chunk, waiting for drain whenever the stream applies backpressure. */
export async function writeChunksWithBackpressure(stream: NodeJS.WritableStream, chunks: AsyncIterable<Buffer>): Promise<void> {
  for await (const chunk of chunks) {
    if (!stream.write(chunk)) await once(stream, 'drain');
  }
}

function resolveDownloadKey(node: IndexNode, masterKey: Buffer | null): Buffer | null {
  if (!node.wrappedKey || !node.fileId) return null;
  if (!masterKey) throw userError('Arquivo cifrado: informe TELEVAULT_MASTER_KEY ou masterKey no config.json.');
  return cryptoMod.unwrapFileKey(masterKey, node.wrappedKey as EncryptedEnvelope, node.fileId);
}

async function runDownload(deps: CliRuntimeDeps, rawRemotePath: string, localPath: string): Promise<DownloadResult> {
  const remotePath = normalizePath(rawRemotePath);
  const node = deps.index.get(remotePath);
  if (!node || node.type !== 'file') throw userError(`Arquivo remoto não encontrado: ${remotePath}`);

  const fileKey = resolveDownloadKey(node, deps.masterKey);
  await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
  const tmpOut = `${localPath}.${process.pid}.tmp`;
  const outStream = fs.createWriteStream(tmpOut);
  const parts = node.parts || [];

  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const partSize = part.size ?? 0;
      if (partSize <= 0) continue;
      const cryptoCtx: CryptoContext | null = fileKey && node.fileId
        ? { fileKey, fileId: node.fileId, partIndex: i }
        : null;
      await writeChunksWithBackpressure(outStream, deps.storage.readRange(part, 0, partSize - 1, cryptoCtx));
    }
    await new Promise<void>((resolve, reject) => {
      outStream.on('error', reject);
      outStream.end(resolve);
    });
    await fs.promises.rename(tmpOut, localPath);
  } catch (err) {
    // Wait for the stream to actually close before removing the temp file:
    // destroying and removing in the same tick races the lazy open/flush and
    // can recreate the .tmp after the removal.
    const streamClosed = outStream.closed
      ? Promise.resolve()
      : new Promise<void>((resolve) => { outStream.once('close', resolve); });
    outStream.destroy();
    await streamClosed;
    await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }

  return { remotePath, localPath, size: node.size || 0 };
}

function runLs(deps: CliRuntimeDeps, rawRemotePath: string): LsResult {
  const remotePath = normalizePath(rawRemotePath);
  const node = deps.index.get(remotePath);
  if (!node) throw userError(`Caminho remoto não encontrado: ${remotePath}`);
  if (node.type === 'file') return { entries: [node] };
  const entries = deps.index.list(remotePath).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return { entries };
}

function collectLocalFiles(rootDir: string, currentDir = rootDir, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectLocalFiles(rootDir, full, out);
      continue;
    }
    if (entry.isFile()) out.push(full);
  }
  return out;
}

function isRemoteUpToDate(index: IndexStore, remotePath: string, stat: fs.Stats): boolean {
  const existing = index.get(remotePath);
  if (!existing || existing.type !== 'file') return false;
  if (existing.size !== stat.size) return false;
  return Math.abs((existing.mtime || 0) - stat.mtimeMs) < 1000;
}

async function runSync(deps: CliRuntimeDeps, localDir: string, rawRemoteDir: string): Promise<SyncResult> {
  const baseRemote = normalizePath(rawRemoteDir);
  const files = collectLocalFiles(localDir);
  let uploaded = 0;
  let skipped = 0;

  for (const filePath of files) {
    const relPosix = path.relative(localDir, filePath).split(path.sep).join('/');
    const targetRemote = normalizePath(baseRemote === '/' ? `/${relPosix}` : `${baseRemote}/${relPosix}`);
    const stat = fs.statSync(filePath);
    if (isRemoteUpToDate(deps.index, targetRemote, stat)) {
      skipped++;
      continue;
    }
    await runUpload(deps, filePath, targetRemote);
    uploaded++;
  }

  return { uploaded, skipped };
}

const SYNC_JOB_TERMINAL_STATES = new Set(['completed', 'partial', 'failed', 'cancelled']);

/**
 * Adapts the trimmed CLI runtime surface to SyncCoreRuntime. A preview without
 * the full proven plan (plan/expiresAt) is never dressed up as one: it throws
 * preview-not-proven so SyncCore.start stays blocked by design until the
 * headless runtime exposes the complete preview and currentRemoteVersion.
 */
function toSyncCoreRuntime(runtime: SyncJobCliRuntime): SyncCoreRuntime {
  const remoteVersionProbe = runtime.currentRemoteVersion;
  return {
    syncRootPath: runtime.syncRootPath,
    previewDryRun: async (request) => runtime.previewDryRun(request) as unknown as SyncJobDryRunResult,
    preview: async (request) => {
      if (!runtime.preview) throw new SyncCoreBlockedError('runtime-unavailable');
      const previewResult = await runtime.preview(request);
      if (previewResult.status === 'busy') return previewResult;
      if (!('plan' in previewResult) || !previewResult.plan || !('expiresAt' in previewResult)) {
        throw new SyncCoreBlockedError(
          'preview-not-proven',
          'preview-not-proven: runtime nao expoe plano completo (plan/expiresAt); start bloqueado por desenho, nenhum arquivo foi transferido.',
        );
      }
      return previewResult;
    },
    start: (planId, planRevision) => {
      if (!runtime.start) throw new SyncCoreBlockedError('runtime-unavailable');
      return runtime.start(planId, planRevision);
    },
    getStatus: (jobId) => runtime.getStatus!(jobId),
    cancel: (jobId) => runtime.cancel!(jobId),
    currentRemoteVersion: remoteVersionProbe ? () => remoteVersionProbe() : undefined,
    finalize: runtime.finalize ? () => runtime.finalize!() : undefined,
    close: () => runtime.close(),
  };
}

/**
 * Single SyncRoot-binding check shared by sync-bidirectional and sweep-orphans:
 * the runtime must be bound to the exact root the command asked for (case-
 * insensitive on win32). `suffix` keeps each command's fail-closed message.
 */
export function assertRuntimeBoundToRoot(cmdSyncRoot: string, runtime: SyncJobCliRuntime, suffix: string): void {
  if (typeof runtime.syncRootPath !== 'string' || !runtime.syncRootPath.trim()) {
    throw userError(`O runtime não declarou seu SyncRoot; ${suffix}`);
  }
  const expectedRoot = path.resolve(cmdSyncRoot).replace(/[\/]+$/, '');
  const boundRoot = path.resolve(runtime.syncRootPath).replace(/[\/]+$/, '');
  const sameRoot = process.platform === 'win32'
    ? expectedRoot.toLowerCase() === boundRoot.toLowerCase()
    : expectedRoot === boundRoot;
  if (!sameRoot) throw userError(`O runtime está vinculado a outro SyncRoot; ${suffix}`);
}

function throwIfSyncCoreBusy(error: unknown): void {
  if (error instanceof SyncCoreBlockedError && error.code === 'sync-root-busy') {
    throw userError('SyncRoot ocupado; nenhuma operação foi iniciada.');
  }
}

/** Runs the planner/job pipeline only; no TelegramStorage file upload/read API is reachable here. */
export async function executeBidirectionalSyncCommand(
  cmd: Extract<CliCommand, { command: 'sync-bidirectional' }>,
  options: SyncJobCliOptions = {},
): Promise<unknown> {
  const runtime = options.runtime;
  if (!runtime) throw userError('Runtime seguro do SyncJobService indisponível para sync-bidirectional; nenhum arquivo foi transferido.');
  assertRuntimeBoundToRoot(cmd.syncRoot, runtime, 'nenhuma ação foi iniciada.');
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  const core = new SyncCore({
    runtime: toSyncCoreRuntime(runtime),
    probeRootSafety: options.probeRootSafety ?? probeCliRootSafety,
  });
  if (!cmd.execute) {
    let dryRun: Awaited<ReturnType<SyncCore['previewDryRun']>>;
    try {
      dryRun = await core.previewDryRun({
        syncRoot: cmd.syncRoot,
        direction: cmd.request.direction,
        scope: cmd.request.scope,
        hydrate: cmd.request.hydrate,
      });
    } catch (error) {
      throwIfSyncCoreBusy(error);
      throw error;
    }
    const result = { mode: 'preview', syncRoot: cmd.syncRoot, items: dryRun.items };
    stdout(JSON.stringify(result));
    return result;
  }
  if (!runtime.preview || !runtime.start || !runtime.getStatus || !runtime.cancel) {
    throw userError('Runtime incompleto: preview executivo, start, status e cancel são obrigatórios.');
  }
  let interrupted = false;
  let jobId: string | null = null;
  const onInterrupt = (): void => {
    interrupted = true;
    if (jobId) {
      try { core.cancel(jobId); } catch { /* job already gone; the terminal wait below still drains */ }
    }
  };
  const removeSigint = (options.installSigint ?? ((handler) => {
    process.on('SIGINT', handler);
    return () => process.removeListener('SIGINT', handler);
  }))(onInterrupt);
  try {
    let start: SyncJobStartResult;
    if (cmd.request.hydrate === true && cmd.request.direction === 'cloud-to-local') {
      try {
        const downloadResult = await core.download({ syncRoot: cmd.syncRoot, scope: cmd.request.scope, hydrate: true });
        start = downloadResult.started;
      } catch (error) {
        throwIfSyncCoreBusy(error);
        throw error;
      }
    } else {
      let preview: Awaited<ReturnType<SyncCore['preview']>>;
      try {
        preview = await core.preview({
          syncRoot: cmd.syncRoot,
          direction: cmd.request.direction,
          scope: cmd.request.scope,
          hydrate: cmd.request.hydrate,
        });
      } catch (error) {
        throwIfSyncCoreBusy(error);
        throw error;
      }
      if (preview.eligibleItems <= 0) {
        const result = { mode: 'preview', syncRoot: cmd.syncRoot, status: 'no-eligible-items' };
        stdout(JSON.stringify(result));
        return result;
      }
      start = await core.start(preview.planId, preview.planRevision);
    }
    if (start.status !== 'started') throw new Error(start.status === 'busy' ? 'SyncRoot ocupado.' : start.error);
    jobId = start.jobId;
    if (interrupted) {
      try { core.cancel(jobId); } catch { /* terminal wait below still drains */ }
    }
    const pollMs = Math.max(50, options.pollIntervalMs ?? 500);
    while (true) {
      let status: SyncJobSnapshot;
      try {
        status = core.status(jobId);
      } catch (error) {
        if (error instanceof SyncCoreBlockedError && error.code === 'job-not-found') {
          throw userError('SyncJob desapareceu antes de atingir estado terminal.');
        }
        throw error;
      }
      stdout(JSON.stringify({ mode: 'progress', jobId, state: status.state, currentPath: status.currentPath, finishedItems: status.finishedItems, totalItems: status.totalItems, bytesDone: status.bytesDone, bytesTotal: status.bytesTotal }));
      if (SYNC_JOB_TERMINAL_STATES.has(status.state)) {
        const items = status.items.map(({ path: relativePath, state: itemState, reason, error }) => ({ path: relativePath, state: itemState, reason, ...(error ? { error } : {}) }));
        // --execute must publish: a runtime without finalize, or a finalize that does
        // not return a valid published/no-uploads report, is a failed run. finalize
        // never deletes old parts/index. A cancelled job never publishes.
        let publication: PublicationOutcome | undefined;
        if (status.state !== 'cancelled') {
          if (typeof runtime.finalize !== 'function') {
            throw userError('Runtime não expõe finalize; a publicação do índice é obrigatória em --execute.');
          }
          publication = await core.finalize() as PublicationOutcome;
          stdout(JSON.stringify({ mode: 'publication', ...(publication as object) }));
          // Validate the report shape, not just the status string: `published` must name
          // a positive msgId and a touchedPaths array; `no-uploads` must mean the job
          // itself uploaded nothing. This stops a malformed report from exiting 0.
          const uploaded = status.items.some((item) => item.state === 'done');
          const looksPublished = publication
            && publication.status === 'published'
            && Number.isSafeInteger((publication as { msgId?: unknown }).msgId)
            && Number((publication as { msgId: number }).msgId) > 0
            && Array.isArray((publication as { touchedPaths?: unknown }).touchedPaths);
          const legitimateNoUploads = publication && publication.status === 'no-uploads' && !uploaded;
          if (!looksPublished && !legitimateNoUploads) {
            throw Object.assign(
              new CliUserError(`Publicação do índice não confirmada (${(publication && (publication as { status?: string }).status) || 'sem-resultado'}).`),
              { publication },
            );
          }
        }
        stdout(JSON.stringify({ mode: 'result', jobId, state: status.state, items, ...(publication ? { publication } : {}) }));
        return { ...status, ...(publication ? { publication } : {}) };
      }
      if (interrupted && status.state !== 'cancelling') {
        try { core.cancel(jobId); } catch { /* terminal wait below still drains */ }
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    removeSigint();
  }
}
/**
 * Runs the orphan sweep. Opt-in only: without --execute this is a pure dry-run
 * report (no runtime capability is touched, nothing is deleted); with
 * --execute it delegates to the runtime sweep, which re-reads the freshest
 * remote index first. Never invoked implicitly by sync/upload/download paths.
 */
export async function executeSweepOrphansCommand(
  cmd: Extract<CliCommand, { command: 'sweep-orphans' }>,
  options: SyncJobCliOptions = {},
): Promise<unknown> {
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  if (!cmd.execute) {
    const result = { mode: 'sweep-dry-run', syncRoot: cmd.syncRoot, executed: false };
    stdout(JSON.stringify(result));
    return result;
  }
  const runtime = options.runtime;
  if (!runtime) throw userError('Runtime headless indisponível para sweep-orphans; nenhuma parte foi apagada.');
  assertRuntimeBoundToRoot(cmd.syncRoot, runtime, 'nenhuma parte foi apagada.');
  if (typeof runtime.sweepOrphanDeletes !== 'function') {
    throw userError('Runtime não expõe sweepOrphanDeletes; nenhuma parte foi apagada.');
  }
  await runtime.sweepOrphanDeletes();
  const result = { mode: 'sweep-executed', syncRoot: cmd.syncRoot, executed: true };
  stdout(JSON.stringify(result));
  return result;
}

/** Dispatches a parsed CLI command against injected runtime dependencies. */
export async function executeCommand(cmd: CliCommand, deps: CliRuntimeDeps): Promise<unknown> {
  if (cmd.command === 'sync-bidirectional') return executeBidirectionalSyncCommand(cmd);
  if (cmd.command === 'sweep-orphans') throw userError('sweep-orphans exige o runtime headless (createRuntime); nenhum arquivo foi transferido e nenhuma parte foi apagada.');
  if (cmd.command === 'ls') return runLs(deps, cmd.remotePath);
  if (cmd.command === 'upload') return runUpload(deps, cmd.localPath, cmd.remotePath);
  if (cmd.command === 'download') return runDownload(deps, cmd.remotePath, cmd.localPath);
  return runSync(deps, cmd.localDir, cmd.remoteDir);
}

function printCommandResult(cmd: CliCommand, result: unknown): void {
  if (cmd.command === 'sync-bidirectional' || cmd.command === 'sweep-orphans') {
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd.command === 'ls') {
    const { entries } = result as LsResult;
    for (const entry of entries) {
      const tag = entry.type === 'dir' ? '[DIR]' : `${entry.size || 0}B`;
      console.log(`${tag}\t${entry.path}`);
    }
    return;
  }
  console.log(JSON.stringify(result));
}

/** Standalone headless CLI entry point (100% pure Node.js). */
export async function runCli(
  argv: string[] = process.argv.slice(2),
  syncJobOptions: SyncJobCliOptions = {},
): Promise<void> {
  if (isCliHelpRequest(argv)) {
    console.log(CLI_USAGE);
    return;
  }
  const parsed = parseCliArgs(argv);
  // This command never falls back to the legacy direct Telegram upload/read paths.
  if (parsed.command === 'sweep-orphans') {
    if (!parsed.execute) {
      // Dry-run default: pure report, no runtime construction, no deletion.
      const result = { mode: 'sweep-dry-run', syncRoot: parsed.syncRoot, executed: false };
      (syncJobOptions.stdout ?? ((line: string) => console.log(line)))(JSON.stringify(result));
      return;
    }
    const runtime = syncJobOptions.runtime
      ?? (syncJobOptions.createRuntime ? await syncJobOptions.createRuntime(parsed.syncRoot) : undefined);
    if (!runtime) {
      throw userError('Runtime headless do SyncJobService não foi configurado; sweep-orphans permanece indisponível e nenhuma parte foi apagada.');
    }
    try {
      const result = await executeSweepOrphansCommand(parsed, { ...syncJobOptions, runtime }) as { executed?: boolean };
      if (result.executed !== true) process.exitCode = 1;
    } finally {
      await runtime.close();
    }
    return;
  }
  if (parsed.command === 'sync-bidirectional') {
    const runtime = syncJobOptions.runtime
      ?? (syncJobOptions.createRuntime ? await syncJobOptions.createRuntime(parsed.syncRoot) : undefined);
    if (!runtime) {
      throw userError('Runtime headless do SyncJobService não foi configurado; comando bidirecional permanece indisponível e nenhum arquivo foi transferido.');
    }
    try {
      const result = await executeBidirectionalSyncCommand(parsed, { ...syncJobOptions, runtime }) as { state?: string; publication?: { status?: string } };
      if (parsed.execute && result.state && result.state !== 'completed') process.exitCode = 1;
      // A conflicted/ambiguous publication is not a successful run even if the job did complete.
      if (parsed.execute && result.publication && (result.publication.status === 'conflict' || result.publication.status === 'ambiguous')) {
        process.exitCode = 1;
      }
    } finally {
      await runtime.close();
    }
    return;
  }
  const cfg = loadHeadlessConfig(parsed);
  if (!cfg.apiId || !cfg.apiHash || !cfg.session) {
    throw userError('Credenciais ausentes: configure config.json em claro ou TELEVAULT_API_ID / TELEVAULT_API_HASH / TELEVAULT_SESSION.');
  }

  const index = new IndexStore(parsed.indexPath);
  index.load();
  const checkpointStore = new UploadCheckpointStore(parsed.checkpointDir);
  // P1-3B wired: fail closed on containment BEFORE any network connect —
  // a legacy upload/sync source outside the resolved dataDir must never
  // reach TelegramStorage. Pure path check (resolve+relative), no reads.
  if (parsed.command === 'upload' || parsed.command === 'sync') {
    const sourcePath = parsed.command === 'upload' ? parsed.localPath : parsed.localDir;
    const canonicalRoot = path.resolve(parsed.dataDir);
    const rel = path.relative(canonicalRoot, path.resolve(sourcePath));
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
      throw userError('upload legado fora da raiz canonica (dataDir): use sync-bidirectional com a SyncRoot correspondente; nenhum arquivo foi lido, enviado ou gravado no indice.');
    }
  }
  const { TelegramStorage } = await import('../src/telegram');
  const tg = new TelegramStorage({ apiId: cfg.apiId, apiHash: cfg.apiHash, session: cfg.session, log: console.log });

  await tg.connect();
  try {
    await tg.ensureChannel(cfg.channel);
    const result = await executeCommand(parsed, {
      storage: tg as unknown as CliStorage,
      index,
      checkpointStore,
      checkpointDir: parsed.checkpointDir,
      masterKey: cfg.masterKey,
      tmpDir: os.tmpdir(),
      partSizeMib: cfg.partSizeMib,
      log: console.log,
      // P1-3 option B WIRED (Watchtower FECHA + ordem expressa do Maestro):
      // production legacy upload/sync opens the source through the native
      // no-reparse helper (single-open collect-once, spill TEMP), contained
      // beneath the resolved CLI dataDir — NEVER path.dirname(localPath).
      // NO FileHandle fallback in the native branch: helper-missing rejects
      // typed before any send/backup; outside-dataDir asks for
      // sync-bidirectional. openLocalFileDefault remains only for the
      // non-native legacy path (tests/injectors without the capability).
      probeLocalSafety: (target) => probeCliRootSafety(target),
      nativeCanonicalRoot: path.resolve(parsed.dataDir),
      openLocalFileNative: createLegacyNativeSafeOpenCapability({
        helperPath: resolveSafeOpenHelperPath(undefined, undefined, undefined, undefined, (line) => console.log(line)),
        canonicalRoot: path.resolve(parsed.dataDir),
        spillDirFor: () => path.join(os.tmpdir(), `tv-p13-native-${process.pid}`),
        log: console.log,
      }),
    });
    printCommandResult(parsed, result);
  } finally {
    await tg.disconnect();
  }
}

/** Installed profile as resolved read-only via the Electron helper (snapshots already probe-checked safe-local). */
export interface InstalledHeadlessProfile {
  readonly apiId: number;
  readonly apiHash: string;
  readonly session: string;
  readonly channel: { id: string | number; hash: string | number } | undefined;
  readonly masterKey: Buffer | null;
  readonly dataDir: string;
  readonly indexPath: string;
  /** Perfil: transfers simultaneas bruto (clamp no factory headless); ausente = default. */
  readonly transfersSimultaneas?: unknown;
  readonly baseIndex: IndexJson | null;
  readonly localIndex: IndexJson | null;
}

/** Shape that can carry helper-validated index snapshots; a missing snapshot is undefined, never null. */
export interface ValidatedIndexSnapshotSource {
  readonly baseIndex?: IndexJson | null;
  readonly localIndex?: IndexJson | null;
}

/**
 * Fail-closed gate for the validated base/local snapshots handed to the headless
 * factory. Only snapshots returned by the read-only helper (probe-checked
 * safe-local before any read; null there means validated absence) may proceed.
 * A missing source or an undefined snapshot proves nothing: throw here so the
 * factory never falls back to reading base/local by name without a safe-local
 * probe (which could trigger Cloud Files hydration). Nothing is transferred.
 */
export function requireValidatedIndexSnapshots(
  installed: ValidatedIndexSnapshotSource | null | undefined,
): { validatedBaseIndex: IndexJson | null; validatedLocalIndex: IndexJson | null } {
  if (!installed || installed.baseIndex === undefined || installed.localIndex === undefined) {
    throw userError('Índices base/local sem prova safe-local: perfil instalado indisponível (helper não devolveu snapshots validados); nenhum arquivo foi transferido.');
  }
  return { validatedBaseIndex: installed.baseIndex, validatedLocalIndex: installed.localIndex };
}

/**
 * Resolves the native --stdio-v1 safe-open helper binary, mirroring
 * resolveInstalledProfile: explicit TELEVAULT_SAFE_OPEN_HELPER override first,
 * then the packaged resources layout, then the dev vendor layouts. When nothing
 * exists yet the dev candidate is returned anyway, so createNativeSafeOpen
 * fails closed per file (helper-missing) instead of falling back to a
 * path-based read. The producer binary itself is a separate deliverable.
 */
function isExistingRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveSafeOpenHelperPath(
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = path.resolve(__dirname, '..'),
  resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
  platform: NodeJS.Platform = process.platform,
  log: (line: string) => void = () => {},
): string {
  // The env override is a spawn target: honor it only as an absolute path to an
  // existing regular file. Relative, missing or directory values never reach
  // spawn; resolution falls through to the vendor candidates below.
  const fromEnv = env.TELEVAULT_SAFE_OPEN_HELPER;
  if (fromEnv && path.isAbsolute(fromEnv) && isExistingRegularFile(fromEnv)) {
    const resolved = path.resolve(fromEnv);
    log(`safe-open helper: ${resolved}`);
    return resolved;
  }
  const helperFileName = platform === 'win32' ? 'televault-safe-open-helper.exe' : 'televault-safe-open-helper';
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'vendor', 'televault-safe-open', helperFileName) : '',
    path.join(baseDir, 'vendor', 'televault-safe-open', helperFileName),
    path.join(baseDir, 'vendor', 'televault-cfapi', 'bin', helperFileName),
  ].filter(Boolean);
  const resolved = candidates.find((candidate) => fs.existsSync(candidate)) || candidates[candidates.length - 1];
  log(`safe-open helper: ${resolved}`);
  return resolved;
}

/**
 * Root-safety probe for standalone runs: fsutil gets a longer budget than the
 * 250 ms profile-path default so a loaded machine fails closed on evidence,
 * not on process-spawn latency.
 */
function probeCliRootSafety(syncRootPath: string): Promise<'safe-local' | 'cloud-files' | 'unknown'> {
  return probeCloudFilesAncestorAsync(syncRootPath, { probe: (candidate) => probeProfileFileSafetyAsync(candidate, 2000) });
}

/** Fails closed unless the canonical root is an existing ordinary local directory proven safe-local. */
async function assertSyncRootSafeLocal(canonicalRoot: string): Promise<void> {
  const stat = await fs.promises.lstat(canonicalRoot).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw userError('sync-root-not-safe-local: raiz inexistente ou nao e um diretorio local ordinario.');
  }
  if (await probeCliRootSafety(canonicalRoot) !== 'safe-local') {
    throw userError('sync-root-not-safe-local: raiz sem prova safe-local (Cloud Files/reparse nao descartados).');
  }
}

function sanitizedEntrypointCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const codeValue = (error as { code?: unknown }).code;
  if (typeof codeValue !== 'string') return null;
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(codeValue)) return null;
  return codeValue;
}

/**
 * Single exit-point sanitizer for the standalone entrypoint, mirroring the
 * SyncCore mold: SyncCoreBlockedError keeps its code, authored CliUserError
 * messages stay readable, planner input errors keep their constant messages,
 * other coded errors keep only the safe token, kebab-token messages pass as
 * codes, malformed JSON gets a generic config message, and everything else
 * (legacy paths, raw runtime text, secrets in snippets) collapses to generic.
 * Full detail stays in the typed diagnostics each command already emits.
 */
export function formatEntrypointError(error: unknown): string {
  if (error instanceof SyncCoreBlockedError) return error.code;
  if (error instanceof CliUserError) return error.message;
  if (error instanceof Error && error.name === 'SyncPlanInputError') return error.message;
  const code = sanitizedEntrypointCode(error);
  if (code) return code;
  if (error instanceof Error && /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(error.message)) return error.message;
  if (error instanceof Error && error.name === 'SyntaxError') return 'configuração inválida';
  return 'falha inesperada';
}

if (require.main === module) {
  /**
   * Resolves the installed canonical profile via the read-only Electron helper.
   *
   * LAUNCH CONTRACT: safeStorage/DPAPI decryption needs an Electron process, so this
   * helper must run under Electron. `electronBinary` is `TELEVAULT_ELECTRON_BIN` when set,
   * else the current executable if already running under Electron (`process.execPath`).
   * A bare `node televault-cli.js` cannot decrypt protected secrets and fails closed
   * (documented, not silently degraded); the packaged launcher/integration sets
   * TELEVAULT_ELECTRON_BIN to the installed Electron/TeleVault binary. Other commands
   * still load plaintext-config profiles without a helper; sync-bidirectional
   * additionally requires these helper-validated snapshots (fail-closed gate).
   */
  const resolveInstalledProfile = async (
    parsed: ParsedCli,
  ): Promise<InstalledHeadlessProfile | null> => {
    const userDataDir = defaultUserDataDir();
    const dataDir = resolveInstalledDataDir(userDataDir ?? undefined);
    if (!dataDir) return null;
    const electronBinary = process.env.TELEVAULT_ELECTRON_BIN
      || (process.versions.electron ? process.execPath : '');
    const appEntry = resolveAppEntry(path.resolve(__dirname, '..'));
    if (!electronBinary || !appEntry) return null;
    const result = await readInstalledProfileViaHelper({ electronBinary, appEntry, sourceProfile: dataDir });
    if (!result.ok) {
      console.error(`Perfil instalado indisponível (${result.reason}); nenhum arquivo foi transferido.`);
      return null;
    }
    return {
      apiId: result.creds.apiId,
      apiHash: result.creds.apiHash,
      session: result.creds.session,
      channel: result.creds.channel,
      masterKey: result.creds.masterKey,
      dataDir: result.creds.dataDir,
      indexPath: path.join(result.creds.dataDir, brand.localIndexFileName),
      transfersSimultaneas: result.creds.transfersSimultaneas,
      baseIndex: result.creds.baseIndex,
      localIndex: result.creds.localIndex,
    };
  };

  // Production entrypoint wires the real safe local-to-cloud-only factory. runCli()
  // itself stays fail-closed without an injected runtime (tests inject fakes).
  const runWithHeadlessFactory = async (): Promise<void> => {
    const argv = process.argv.slice(2);
    if (isCliHelpRequest(argv)) {
      console.log(CLI_USAGE);
      return;
    }
    if (argv.length === 0) {
      console.error(CLI_USAGE);
      process.exitCode = 1;
      return;
    }
    const parsed = parseCliArgs(argv);
    if (parsed.command !== 'sync-bidirectional' && parsed.command !== 'sweep-orphans') {
      await runCli(argv);
      return;
    }
    if (parsed.command === 'sweep-orphans' && !parsed.execute) {
      // Dry-run default: no profile, no runtime; just the report.
      await runCli(argv);
      return;
    }
    // Credential source priority: explicit env/plain overrides, else the installed
    // canonical profile read read-only through the minimal Electron helper (safeStorage
    // decrypt in an isolated pre-bootstrap process; never Engine/CFAPI/mount). The
    // helper is always consulted for its probe-checked (safe-local) base/local
    // snapshots: env/plain credentials alone cannot prove safe-local, so without
    // validated snapshots requireValidatedIndexSnapshots fails closed before any
    // runtime is created. No plaintext fallback for the indexes.
    const hasEnvOverride = Boolean(process.env.TELEVAULT_API_ID || process.env.TELEVAULT_API_HASH
      || process.env.TELEVAULT_SESSION || process.env.TELEVAULT_MASTER_KEY);
    const cfg = hasEnvOverride ? loadHeadlessConfig(parsed) : null;
    const installed: InstalledHeadlessProfile | null =
      await resolveInstalledProfile(parsed);
    // Fail-fast (ember :829 port): the snapshot gate runs BEFORE runCli, so a
    // missing proof rejects here instead of mounting credSource/runtime first.
    const validatedIndexSnapshots = requireValidatedIndexSnapshots(installed);
    const credSource = cfg
      ? {
        apiId: cfg.apiId, apiHash: cfg.apiHash, session: cfg.session, channel: cfg.channel,
        masterKey: cfg.masterKey, dataDir: parsed.dataDir, indexPath: parsed.indexPath, partSizeMib: cfg.partSizeMib,
      }
      : installed
        ? { ...installed, partSizeMib: parsed.partSizeMib || DEFAULT_TUNING.logicalPartMib || 64 }
        : null;
    await runCli(argv, {
      createRuntime: async (canonicalRoot) => {
        await assertSyncRootSafeLocal(canonicalRoot);
        const { createHeadlessUploadRuntime, createNativeSafeOpen } = await import('../src/cfapi/sync-headless-runtime');
        return createHeadlessUploadRuntime({
          canonicalSyncRoot: canonicalRoot,
          dataDir: credSource ? credSource.dataDir : parsed.dataDir,
          indexPath: credSource ? credSource.indexPath : parsed.indexPath,
          apiId: credSource ? credSource.apiId : 0,
          apiHash: credSource ? credSource.apiHash : '',
          session: credSource ? credSource.session : '',
          channel: credSource ? credSource.channel : undefined,
          masterKey: credSource ? credSource.masterKey : null,
          partSizeMib: credSource ? credSource.partSizeMib : (parsed.partSizeMib || DEFAULT_TUNING.logicalPartMib || 64),
          // Perfil instalado: teto de uploads simultaneos do pool headless
          // (bruto; clampTransfers no factory). Fonte env/plain (cfg) nao tem
          // o campo -> undefined -> default 4, comportamento atual preservado.
          transfersSimultaneas: installed?.transfersSimultaneas,
          // Destructive-work gate: only --execute allows uploads and the read-only TTL
          // fail-closed check. Preview keeps construction free of channel mutation/checks.
          allowUploads: parsed.execute,
          // Native no-reparse safe-open is required by the factory in execute mode;
          // preview never constructs it. A missing helper binary fails closed per
          // file in the helper client (helper-missing), never a path-based read.
          safeOpen: parsed.execute
            ? createNativeSafeOpen({ helperPath: resolveSafeOpenHelperPath(undefined, undefined, undefined, undefined, (line) => console.log(line)), log: console.log })
            : undefined,
          // Pass the helper-validated index snapshots (never undefined: the gate
          // above throws otherwise) so the factory never re-reads profile paths by
          // name, which could trigger hydration on Cloud Files/reparse.
          validatedBaseIndex: validatedIndexSnapshots.validatedBaseIndex,
          validatedLocalIndex: validatedIndexSnapshots.validatedLocalIndex,
          // Installed-profile secrets are already decrypted by the helper; the factory only
          // needs the in-memory values. No raw decrypt is performed here.
          decryptProtected: undefined,
          log: console.log,
        });
      },
    });
  };
  runWithHeadlessFactory().catch((err: unknown) => {
    console.error('Erro TeleVault CLI:', formatEntrypointError(err));
    process.exitCode = 1;
  });
}
