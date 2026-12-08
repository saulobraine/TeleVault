'use strict';
// Headless 100% pure-Node CLI for TeleVault (Desktop & Linux VPS) without Electron.
import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { pipeline } from 'node:stream/promises';
import * as cryptoMod from '../src/crypto';
import * as brand from '../src/brand';
import type { EncryptedEnvelope } from '../src/crypto';
import { IndexStore, baseOf, normalizePath, parentOf } from '../src/index-store';
import type { ChatRef, IndexJson, IndexNode, IndexPart } from '../src/index-store';
import { DEFAULT_TUNING, TelegramStorage, ensureNoAutoDelete } from '../src/telegram';
import type { CryptoContext, EnsuredChannel, SavedChannel, TtlClient } from '../src/telegram';
import { UploadCheckpointStore, checkpointPartsToIndexParts } from '../src/webdav/upload-checkpoint';
import type { CheckpointPart, UploadCheckpoint } from '../src/webdav/upload-checkpoint';
import { SyncJobService } from '../src/cfapi/sync-jobs';
import type { SyncJobSnapshot, SyncJobStartResult } from '../src/cfapi/sync-jobs';
import { createHeadlessUploadRuntime } from '../src/cfapi/sync-headless-runtime';
import {
  defaultUserDataDir,
  readInstalledProfileViaHelper,
  resolveAppEntry,
  resolveInstalledDataDir,
} from './profile-helper-client';
import type { SyncPlanDirection, SyncPlanRequest, SyncPlanScope } from '../src/cfapi/sync-planner';

export type CliCommand =
  | { command: 'ls'; remotePath: string }
  | { command: 'upload'; localPath: string; remotePath: string }
  | { command: 'download'; remotePath: string; localPath: string }
  | { command: 'sync'; localDir: string; remoteDir: string }
  | { command: 'sync-bidirectional'; syncRoot: string; request: SyncPlanRequest; execute: boolean };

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
  uploadFile(localPath: string, fileName: string, caption: string, chatRef?: ChatRef | null): Promise<{ msgId: number }>;
  readRange(part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null): AsyncIterable<Buffer>;
  deleteMessages(ids: number[], ref?: ChatRef | null): Promise<void>;
  backupIndex(json: IndexJson, tmpDir: string, masterKey?: Buffer | null): Promise<number>;
}

export type PublicationOutcome = { status?: string; [key: string]: unknown };

export interface SyncJobCliRuntime {
  /** Canonical local SyncRoot this runtime is bound to; must match CLI --syncRoot. */
  readonly syncRootPath: string;
  previewDryRun(request: SyncPlanRequest): Promise<{ status: 'ready'; items: Array<{ path: string; status: string; reason: string }> } | { status: 'busy' }>;
  preview?(request: SyncPlanRequest): Promise<{ status: 'ready'; planId: string; planRevision: number; eligibleItems: number } | { status: 'busy' }>;
  start?(planId: string, planRevision: number): Promise<SyncJobStartResult>;
  getStatus?(jobId: string): SyncJobSnapshot | null;
  cancel?(jobId: string): SyncJobSnapshot | null;
  /**
   * Publishes the merged result of executed uploads (encrypted index backup).
   * Optional: preview-only runtimes omit it. Must never delete old parts/index.
   */
  finalize?(): Promise<PublicationOutcome>;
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
}

export interface CliRuntimeDeps {
  storage: CliStorage;
  index: IndexStore;
  checkpointStore: UploadCheckpointStore;
  masterKey: Buffer | null;
  tmpDir: string;
  partSizeMib: number;
  log?: (...args: unknown[]) => void;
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

interface PartPlan {
  partIndex: number;
  plainStart: number;
  plainEnd: number;
  plainSize: number;
  encSize: number;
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
  if (!val || val.startsWith('--')) throw new Error(`Falta valor para ${flag}`);
  return val;
}

function parseCommandArgs(positional: string[], options: {
  direction: SyncPlanDirection;
  all: boolean;
  hydrate: boolean;
  execute: boolean;
}): CliCommand {
  const cmd = positional[0];
  if (!cmd) throw new Error('Informe um comando: upload, download, ls ou sync.');
  if (cmd === 'ls') {
    return { command: 'ls', remotePath: positional[1] || '/' };
  }
  if (cmd === 'upload') {
    if (!positional[1] || !positional[2]) throw new Error('Uso: televault-cli upload <localPath> <remotePath>');
    return { command: 'upload', localPath: positional[1], remotePath: positional[2] };
  }
  if (cmd === 'download') {
    if (!positional[1] || !positional[2]) throw new Error('Uso: televault-cli download <remotePath> <localPath>');
    return { command: 'download', remotePath: positional[1], localPath: positional[2] };
  }
  if (cmd === 'sync') {
    if (!positional[1]) throw new Error('Uso: televault-cli sync <localDir> [remoteDir]');
    return { command: 'sync', localDir: positional[1], remoteDir: positional[2] || '/' };
  }
  if (cmd === 'sync-bidirectional') {
    if (!positional[1]) throw new Error('Uso: televault-cli sync-bidirectional <syncRoot> [relativePath ...] [--all] [--direction local-to-cloud|cloud-to-local] [--hydrate] [--execute]');
    const paths = positional.slice(2);
    if (options.all && paths.length) throw new Error('Use --all ou caminhos selecionados, não ambos.');
    if (!options.all && paths.length === 0) throw new Error('Informe caminhos relativos ou use --all.');
    if (options.hydrate && options.direction !== 'cloud-to-local') {
      throw new Error('--hydrate só é válido com --direction cloud-to-local.');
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
  throw new Error(`Comando desconhecido: ${cmd}. Use upload, download, ls, sync ou sync-bidirectional.`);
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

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') { dataDir = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--config') { configPath = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--index') { indexPath = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--checkpoint-dir') { checkpointDir = path.resolve(readNextFlagValue(argv, i++, arg)); continue; }
    if (arg === '--part-size-mib') { partSizeMib = Math.max(1, Number(readNextFlagValue(argv, i++, arg)) || 1); continue; }
    if (arg === '--direction') {
      const value = readNextFlagValue(argv, i++, arg);
      if (value !== 'local-to-cloud' && value !== 'cloud-to-local') throw new Error('--direction deve ser local-to-cloud ou cloud-to-local.');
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

  return {
    apiId: Number(env.TELEVAULT_API_ID || raw.apiId || 0),
    apiHash: String(env.TELEVAULT_API_HASH || raw.apiHash || ''),
    session: String(env.TELEVAULT_SESSION || raw.session || ''),
    masterKey: parseMasterKey(env.TELEVAULT_MASTER_KEY ?? raw.masterKey),
    channel,
    partSizeMib: opts.partSizeMib || Number(raw.partSizeMib) || DEFAULT_TUNING.logicalPartMib || 64,
  };
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function buildPartPlans(totalPlain: number, partSizeMib: number, encrypted: boolean): PartPlan[] {
  if (totalPlain === 0) return [];
  const partBytes = Math.max(1, partSizeMib) * 1024 * 1024;
  const plans: PartPlan[] = [];
  let offset = 0;
  let partIndex = 0;
  while (offset < totalPlain) {
    const plainEnd = Math.min(totalPlain, offset + partBytes);
    const plainSize = plainEnd - offset;
    const encSize = encrypted ? cryptoMod.encryptedSizeForPlain(plainSize) : plainSize;
    plans.push({ partIndex, plainStart: offset, plainEnd, plainSize, encSize });
    offset = plainEnd;
    partIndex++;
  }
  return plans;
}

async function writePartTempFile(
  localPath: string,
  plan: PartPlan,
  tmpPartPath: string,
  cryptoCtx: { fileKey: Buffer; fileId: string } | null
): Promise<void> {
  const readStream = fs.createReadStream(localPath, { start: plan.plainStart, end: plan.plainEnd - 1 });
  const writeStream = fs.createWriteStream(tmpPartPath);
  if (!cryptoCtx) {
    await pipeline(readStream, writeStream);
    return;
  }
  const encryptStream = cryptoMod.createBlockEncryptStream({
    fileKey: cryptoCtx.fileKey,
    fileId: cryptoCtx.fileId,
    partIndex: plan.partIndex,
  });
  await pipeline(readStream, encryptStream, writeStream);
}

interface UploadSession {
  fileId: string;
  fileKey: Buffer | null;
  wrappedKey: EncryptedEnvelope | null;
  parts: CheckpointPart[];
  resumedFrom: number;
}

async function prepareUploadSession(
  deps: CliRuntimeDeps,
  remotePath: string,
  totalPlain: number,
  contentSha256: string,
  plans: PartPlan[]
): Promise<UploadSession> {
  if (!deps.masterKey) {
    return { fileId: '', fileKey: null, wrappedKey: null, parts: [], resumedFrom: 0 };
  }
  const existing = await deps.checkpointStore.load(remotePath);
  if (existing) {
    const unwrapped = deps.checkpointStore.validateMatch(existing, {
      reqPath: remotePath,
      totalPlain,
      partSizeMib: deps.partSizeMib,
      contentSha256,
      partsMeta: plans.map((p) => ({ plainSize: p.plainSize, encSize: p.encSize })),
      masterKey: deps.masterKey,
    });
    if (unwrapped) {
      return {
        fileId: existing.fileId,
        fileKey: unwrapped,
        wrappedKey: existing.wrappedKey,
        parts: [...existing.parts],
        resumedFrom: existing.parts.length,
      };
    }
  }

  const fileId = crypto.randomUUID();
  const fileKey = cryptoMod.generateFileKey();
  const wrappedKey = cryptoMod.wrapFileKey(deps.masterKey, fileKey, fileId);
  return { fileId, fileKey, wrappedKey, parts: [], resumedFrom: 0 };
}

async function persistCheckpointIfEncrypted(
  deps: CliRuntimeDeps,
  session: UploadSession,
  remotePath: string,
  totalPlain: number,
  contentSha256: string
): Promise<void> {
  if (!session.wrappedKey) return;
  const cp: UploadCheckpoint = {
    v: 1,
    reqPath: remotePath,
    totalPlain,
    partSizeMib: deps.partSizeMib,
    contentSha256,
    fileId: session.fileId,
    wrappedKey: session.wrappedKey,
    ref: null,
    parts: session.parts,
  };
  await deps.checkpointStore.save(cp);
}

function toIndexParts(session: UploadSession): IndexPart[] {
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
      parts: session.parts,
    });
  }
  return session.parts.map((p) => ({ msgId: p.msgId, size: p.plainSize }));
}

async function guardChannelTtl(deps: CliRuntimeDeps, log: (...args: unknown[]) => void): Promise<void> {
  if (!deps.storage.peer) return;
  await ensureNoAutoDelete(deps.storage.client, deps.storage.peer, log);
}

async function runUpload(deps: CliRuntimeDeps, localPath: string, rawRemotePath: string): Promise<UploadResult> {
  const log = deps.log || console.log;
  const remotePath = normalizePath(rawRemotePath);
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) throw new Error(`Não é um arquivo: ${localPath}`);

  await guardChannelTtl(deps, log);
  const contentSha256 = await computeFileSha256(localPath);
  const plans = buildPartPlans(stat.size, deps.partSizeMib, Boolean(deps.masterKey));
  const session = await prepareUploadSession(deps, remotePath, stat.size, contentSha256, plans);

  for (let i = session.resumedFrom; i < plans.length; i++) {
    const plan = plans[i];
    const tmpPart = path.join(deps.tmpDir, `tv-cli-part-${process.pid}-${i}-${crypto.randomBytes(4).toString('hex')}.bin`);
    try {
      const cryptoCtx = session.fileKey ? { fileKey: session.fileKey, fileId: session.fileId } : null;
      await writePartTempFile(localPath, plan, tmpPart, cryptoCtx);
      const partName = plans.length > 1 ? `${baseOf(remotePath)}.part${i + 1}` : baseOf(remotePath);
      const { msgId } = await deps.storage.uploadFile(tmpPart, partName, '');
      session.parts.push({ partIndex: i, msgId, plainSize: plan.plainSize, encSize: plan.encSize });
      await persistCheckpointIfEncrypted(deps, session, remotePath, stat.size, contentSha256);
    } finally {
      await fs.promises.rm(tmpPart, { force: true }).catch(() => {});
    }
  }

  deps.index.mkdirp(parentOf(remotePath), true);
  deps.index.putFile(remotePath, {
    size: stat.size,
    parts: toIndexParts(session),
    mtime: Math.floor(stat.mtimeMs),
    fileId: session.fileId || undefined,
    wrappedKey: session.wrappedKey || undefined,
  });
  await deps.checkpointStore.remove(remotePath);
  deps.index.saveNow();
  await deps.storage.backupIndex(deps.index.toJSON(), deps.tmpDir, deps.masterKey);

  return { remotePath, size: stat.size, parts: plans.length, resumedFrom: session.resumedFrom };
}

function resolveDownloadKey(node: IndexNode, masterKey: Buffer | null): Buffer | null {
  if (!node.wrappedKey || !node.fileId) return null;
  if (!masterKey) throw new Error('Arquivo cifrado: informe TELEVAULT_MASTER_KEY ou masterKey no config.json.');
  return cryptoMod.unwrapFileKey(masterKey, node.wrappedKey as EncryptedEnvelope, node.fileId);
}

async function runDownload(deps: CliRuntimeDeps, rawRemotePath: string, localPath: string): Promise<DownloadResult> {
  const remotePath = normalizePath(rawRemotePath);
  const node = deps.index.get(remotePath);
  if (!node || node.type !== 'file') throw new Error(`Arquivo remoto não encontrado: ${remotePath}`);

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
      for await (const chunk of deps.storage.readRange(part, 0, partSize - 1, cryptoCtx)) {
        outStream.write(chunk);
      }
    }
    await new Promise<void>((resolve, reject) => {
      outStream.on('error', reject);
      outStream.end(resolve);
    });
    await fs.promises.rename(tmpOut, localPath);
  } catch (err) {
    outStream.destroy();
    await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }

  return { remotePath, localPath, size: node.size || 0 };
}

function runLs(deps: CliRuntimeDeps, rawRemotePath: string): LsResult {
  const remotePath = normalizePath(rawRemotePath);
  const node = deps.index.get(remotePath);
  if (!node) throw new Error(`Caminho remoto não encontrado: ${remotePath}`);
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

/** Runs the planner/job pipeline only; no TelegramStorage file upload/read API is reachable here. */
export async function executeBidirectionalSyncCommand(
  cmd: Extract<CliCommand, { command: 'sync-bidirectional' }>,
  options: SyncJobCliOptions = {},
): Promise<unknown> {
  const runtime = options.runtime;
  if (!runtime) throw new Error('Runtime seguro do SyncJobService indisponível para sync-bidirectional; nenhum arquivo foi transferido.');
  if (typeof runtime.syncRootPath !== 'string' || !runtime.syncRootPath.trim()) {
    throw new Error('O runtime não declarou seu SyncRoot; nenhuma ação foi iniciada.');
  }
  const expectedRoot = path.resolve(cmd.syncRoot).replace(/[\\/]+$/, '');
  const boundRoot = path.resolve(runtime.syncRootPath).replace(/[\\/]+$/, '');
  const sameRoot = process.platform === 'win32'
    ? expectedRoot.toLowerCase() === boundRoot.toLowerCase()
    : expectedRoot === boundRoot;
  if (!sameRoot) throw new Error('O runtime está vinculado a outro SyncRoot; nenhuma ação foi iniciada.');
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  if (!cmd.execute) {
    const preview = await runtime.previewDryRun(cmd.request);
    if (preview.status === 'busy') throw new Error('SyncRoot ocupado; nenhuma operação foi iniciada.');
    const result = { mode: 'preview', syncRoot: cmd.syncRoot, items: preview.items };
    stdout(JSON.stringify(result));
    return result;
  }
  const preview = await runtime.preview?.(cmd.request);
  if (!preview) throw new Error('O runtime não expõe a API de preview do planner.');
  if (preview.status === 'busy') throw new Error('SyncRoot ocupado; nenhuma operação foi iniciada.');
  if (!runtime.start || !runtime.getStatus || !runtime.cancel || !('planId' in preview)) {
    throw new Error('Runtime incompleto: preview executivo, start, status e cancel são obrigatórios.');
  }
  if (preview.eligibleItems <= 0) {
    const result = { mode: 'preview', syncRoot: cmd.syncRoot, status: 'no-eligible-items' };
    stdout(JSON.stringify(result));
    return result;
  }
  let interrupted = false;
  let jobId: string | null = null;
  const onInterrupt = (): void => {
    interrupted = true;
    if (jobId) runtime.cancel!(jobId);
  };
  const removeSigint = (options.installSigint ?? ((handler) => {
    process.on('SIGINT', handler);
    return () => process.removeListener('SIGINT', handler);
  }))(onInterrupt);
  try {
    const start: SyncJobStartResult = await runtime.start(preview.planId, preview.planRevision);
    if (start.status !== 'started') throw new Error(start.status === 'busy' ? 'SyncRoot ocupado.' : start.error);
    jobId = start.jobId;
    if (interrupted) runtime.cancel(jobId);
    const pollMs = Math.max(50, options.pollIntervalMs ?? 500);
    while (true) {
      const status = runtime.getStatus(jobId);
      if (!status) throw new Error('SyncJob desapareceu antes de atingir estado terminal.');
      stdout(JSON.stringify({ mode: 'progress', jobId, state: status.state, currentPath: status.currentPath, finishedItems: status.finishedItems, totalItems: status.totalItems, bytesDone: status.bytesDone, bytesTotal: status.bytesTotal }));
      if (SYNC_JOB_TERMINAL_STATES.has(status.state)) {
        const items = status.items.map(({ path: relativePath, state: itemState, reason, error }) => ({ path: relativePath, state: itemState, reason, ...(error ? { error } : {}) }));
        // --execute must publish: a runtime without finalize, or a finalize that does
        // not return a valid published/no-uploads report, is a failed run. finalize
        // never deletes old parts/index. A cancelled job never publishes.
        let publication: PublicationOutcome | undefined;
        if (status.state !== 'cancelled') {
          if (typeof runtime.finalize !== 'function') {
            throw new Error('Runtime não expõe finalize; a publicação do índice é obrigatória em --execute.');
          }
          publication = await runtime.finalize() as PublicationOutcome;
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
              new Error(`Publicação do índice não confirmada (${(publication && (publication as { status?: string }).status) || 'sem-resultado'}).`),
              { publication },
            );
          }
        }
        stdout(JSON.stringify({ mode: 'result', jobId, state: status.state, items, ...(publication ? { publication } : {}) }));
        return { ...status, ...(publication ? { publication } : {}) };
      }
      if (interrupted && status.state !== 'cancelling') runtime.cancel(jobId);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    removeSigint();
  }
}

/** Dispatches a parsed CLI command against injected runtime dependencies. */
export async function executeCommand(cmd: CliCommand, deps: CliRuntimeDeps): Promise<unknown> {
  if (cmd.command === 'sync-bidirectional') return executeBidirectionalSyncCommand(cmd);
  if (cmd.command === 'ls') return runLs(deps, cmd.remotePath);
  if (cmd.command === 'upload') return runUpload(deps, cmd.localPath, cmd.remotePath);
  if (cmd.command === 'download') return runDownload(deps, cmd.remotePath, cmd.localPath);
  return runSync(deps, cmd.localDir, cmd.remoteDir);
}

function printCommandResult(cmd: CliCommand, result: unknown): void {
  if (cmd.command === 'sync-bidirectional') {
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
  const parsed = parseCliArgs(argv);
  // This command never falls back to the legacy direct Telegram upload/read paths.
  if (parsed.command === 'sync-bidirectional') {
    const runtime = syncJobOptions.runtime
      ?? (syncJobOptions.createRuntime ? await syncJobOptions.createRuntime(parsed.syncRoot) : undefined);
    if (!runtime) {
      throw new Error('Runtime headless do SyncJobService não foi configurado; comando bidirecional permanece indisponível e nenhum arquivo foi transferido.');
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
    throw new Error('Credenciais ausentes: configure config.json em claro ou TELEVAULT_API_ID / TELEVAULT_API_HASH / TELEVAULT_SESSION.');
  }

  const index = new IndexStore(parsed.indexPath);
  index.load();
  const checkpointStore = new UploadCheckpointStore(parsed.checkpointDir);
  const tg = new TelegramStorage({ apiId: cfg.apiId, apiHash: cfg.apiHash, session: cfg.session, log: console.log });

  await tg.connect();
  try {
    await tg.ensureChannel(cfg.channel);
    const result = await executeCommand(parsed, {
      storage: tg as unknown as CliStorage,
      index,
      checkpointStore,
      masterKey: cfg.masterKey,
      tmpDir: os.tmpdir(),
      partSizeMib: cfg.partSizeMib,
      log: console.log,
    });
    printCommandResult(parsed, result);
  } finally {
    await tg.disconnect();
  }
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
   * TELEVAULT_ELECTRON_BIN to the installed Electron/TeleVault binary. Plaintext-config
   * profiles still load without a helper.
   */
  const resolveInstalledProfile = async (
    parsed: ParsedCli,
  ): Promise<{ apiId: number; apiHash: string; session: string; channel: { id: string | number; hash: string | number } | undefined; masterKey: Buffer | null; dataDir: string; indexPath: string; baseIndex: unknown; localIndex: unknown } | null> => {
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
      baseIndex: result.creds.baseIndex,
      localIndex: result.creds.localIndex,
    };
  };

  // Production entrypoint wires the real safe local-to-cloud-only factory. runCli()
  // itself stays fail-closed without an injected runtime (tests inject fakes).
  const runWithHeadlessFactory = async (): Promise<void> => {
    const argv = process.argv.slice(2);
    const parsed = parseCliArgs(argv);
    if (parsed.command !== 'sync-bidirectional') {
      await runCli(argv);
      return;
    }
    // Credential source priority: explicit env/plain overrides, else the installed
    // canonical profile read read-only through the minimal Electron helper (safeStorage
    // decrypt in an isolated pre-bootstrap process; never Engine/CFAPI/mount). No
    // plaintext fallback: if the helper or decrypt is unavailable, fail closed.
    const hasEnvOverride = Boolean(process.env.TELEVAULT_API_ID || process.env.TELEVAULT_API_HASH
      || process.env.TELEVAULT_SESSION || process.env.TELEVAULT_MASTER_KEY);
    const cfg = hasEnvOverride ? loadHeadlessConfig(parsed) : null;
    const installed: { apiId: number; apiHash: string; session: string; channel: { id: string | number; hash: string | number } | undefined; masterKey: Buffer | null; dataDir: string; indexPath: string; baseIndex: unknown; localIndex: unknown } | null =
      !hasEnvOverride ? await resolveInstalledProfile(parsed) : null;
    const credSource = cfg
      ? {
        apiId: cfg.apiId, apiHash: cfg.apiHash, session: cfg.session, channel: cfg.channel,
        masterKey: cfg.masterKey, dataDir: parsed.dataDir, indexPath: parsed.indexPath, partSizeMib: cfg.partSizeMib,
      }
      : installed
        ? { ...installed, partSizeMib: parsed.partSizeMib || DEFAULT_TUNING.logicalPartMib || 64 }
        : null;
    await runCli(argv, {
      createRuntime: (canonicalRoot) => createHeadlessUploadRuntime({
        canonicalSyncRoot: canonicalRoot,
        dataDir: credSource ? credSource.dataDir : parsed.dataDir,
        indexPath: credSource ? credSource.indexPath : parsed.indexPath,
        apiId: credSource ? credSource.apiId : 0,
        apiHash: credSource ? credSource.apiHash : '',
        session: credSource ? credSource.session : '',
        channel: credSource ? credSource.channel : undefined,
        masterKey: credSource ? credSource.masterKey : null,
        partSizeMib: credSource ? credSource.partSizeMib : (parsed.partSizeMib || DEFAULT_TUNING.logicalPartMib || 64),
        // Destructive-work gate: only --execute allows uploads and the read-only TTL
        // fail-closed check. Preview keeps construction free of channel mutation/checks.
        allowUploads: parsed.execute,
        // Pass the helper-validated index snapshots so the factory never re-reads the
        // profile paths by name (which could trigger hydration on Cloud Files/reparse).
        validatedBaseIndex: installed?.baseIndex as IndexJson | null,
        validatedLocalIndex: installed?.localIndex as IndexJson | null,
        // Installed-profile secrets are already decrypted by the helper; the factory only
        // needs the in-memory values. No raw decrypt is performed here.
        decryptProtected: undefined,
        log: console.log,
      }),
    });
  };
  runWithHeadlessFactory().catch((err: unknown) => {
    console.error('Erro TeleVault CLI:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
