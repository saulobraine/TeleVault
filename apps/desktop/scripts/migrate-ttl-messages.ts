'use strict';
// Standalone CLI to inspect and migrate Telegram messages with ttlPeriod > 0 without re-uploading.
import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { Api } from 'telegram';
import { IndexStore } from '../src/index-store';
import type { ChatRef, IndexJson, IndexPart } from '../src/index-store';
import { TelegramStorage, bigIntOf, ensureNoAutoDelete } from '../src/telegram';
import type { BigIntLike } from '../src/telegram/protocol';

export interface CliOptions {
  apply: boolean;
  dryRun: boolean;
  confirmAppClosed: boolean;
  deleteOld: boolean;
  batchSize: number;
  dataDir: string;
  hasCustomDataDir: boolean;
  configPath: string;
  indexPath: string;
}

export interface MigrationClient {
  invoke(request: unknown): Promise<unknown>;
}

export interface MigrateParams {
  client: MigrationClient;
  index: IndexStore;
  mainChannel: ChatRef;
  apply: boolean;
  confirmAppClosed: boolean;
  deleteOld: boolean;
  batchSize?: number;
  backupIndexFn: (json: IndexJson) => Promise<number>;
  sleepFn?: (ms: number) => Promise<void>;
  log?: (...args: unknown[]) => void;
}

export interface MigrateReport {
  dryRun: boolean;
  totalParts: number;
  expiringCount: number;
  migratedCount: number;
  skippedCount: number;
  deletedCount: number;
  backupMsgId: number | null;
}

interface PartEntry {
  part: IndexPart;
  chat: ChatRef;
}

interface ChannelGroup {
  key: string;
  chat: ChatRef;
  entries: PartEntry[];
}

interface OldMessageRef {
  chat: ChatRef;
  msgId: number;
}

interface RawMessageLike {
  id?: unknown;
  date?: unknown;
  ttlPeriod?: unknown;
}

interface RpcErrorLike {
  seconds?: unknown;
  errorMessage?: unknown;
  message?: unknown;
}

function defaultDataDir(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'TeleVault', 'dados');
}

function readNextArg(argv: string[], index: number, flag: string): string {
  const val = argv[index + 1];
  if (!val || val.startsWith('--')) throw new Error(`Falta valor para ${flag}`);
  return val;
}

/** Parses and validates CLI flags, enforcing `--confirm-app-closed` for `--apply`. */
export function parseCliArgs(argv: string[]): CliOptions {
  let apply = false;
  let confirmAppClosed = false;
  let deleteOld = false;
  let batchSize = 100;
  let dataDir = defaultDataDir();
  let hasCustomDataDir = false;
  let configPath = '';
  let indexPath = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') { apply = true; continue; }
    if (arg === '--dry-run') { apply = false; continue; }
    if (arg === '--confirm-app-closed') { confirmAppClosed = true; continue; }
    if (arg === '--delete-old') { deleteOld = true; continue; }
    if (arg === '--batch-size') { batchSize = Math.max(1, Math.min(100, Number(readNextArg(argv, ++i - 1, arg)) || 100)); continue; }
    if (arg === '--data-dir') { dataDir = path.resolve(readNextArg(argv, ++i - 1, arg)); hasCustomDataDir = true; continue; }
    if (arg === '--config') { configPath = path.resolve(readNextArg(argv, ++i - 1, arg)); continue; }
    if (arg === '--index') { indexPath = path.resolve(readNextArg(argv, ++i - 1, arg)); continue; }
  }

  if (apply && !confirmAppClosed) {
    throw new Error('Modo --apply bloqueado: passe --confirm-app-closed após fechar o TeleVault para evitar conflito com o IndexStore em RAM.');
  }

  return {
    apply,
    dryRun: !apply,
    confirmAppClosed,
    deleteOld,
    batchSize,
    dataDir,
    hasCustomDataDir,
    configPath: configPath || path.join(dataDir, 'config.json'),
    indexPath: indexPath || path.join(dataDir, 'indice.json'),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractFloodSeconds(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const rpcErr = err as RpcErrorLike;
  if (typeof rpcErr.seconds === 'number' && Number.isFinite(rpcErr.seconds)) return rpcErr.seconds;
  const text = `${String(rpcErr.errorMessage || '')} ${String(rpcErr.message || '')}`;
  const match = /FLOOD_WAIT_(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

async function invokeWithFloodBackoff<T>(
  fn: () => Promise<T>,
  sleepFn: (ms: number) => Promise<void>,
  log: (...args: unknown[]) => void,
  maxRetries = 5
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const waitSeconds = extractFloodSeconds(err);
      if (waitSeconds === null || attempt >= maxRetries) throw err;
      attempt++;
      const delayMs = Math.max(0, (waitSeconds + 1) * 1000);
      log(`FLOOD_WAIT (${waitSeconds}s) — aguardando ${delayMs}ms (tentativa ${attempt}/${maxRetries})`);
      await sleepFn(delayMs);
    }
  }
}

function channelKey(chat: ChatRef): string {
  return `${chat.type}:${String(chat.id ?? '')}`;
}

function peerForChat(chat: ChatRef): Api.TypeInputPeer {
  if (chat.type === 'channel') {
    return new Api.InputPeerChannel({
      channelId: bigIntOf(chat.id!),
      accessHash: bigIntOf(chat.hash || 0),
    });
  }
  if (chat.type === 'chat') {
    return new Api.InputPeerChat({ chatId: bigIntOf(chat.id!) });
  }
  if (chat.type === 'self') return new Api.InputPeerSelf();
  return new Api.InputPeerUser({
    userId: bigIntOf(chat.id!),
    accessHash: bigIntOf(chat.hash || 0),
  });
}

function collectChannelGroups(index: IndexStore, mainChannel: ChatRef): ChannelGroup[] {
  const groups = new Map<string, ChannelGroup>();
  for (const node of index.nodes.values()) {
    if (node.type !== 'file' || !Array.isArray(node.parts)) continue;
    for (const part of node.parts) {
      if (!Number.isInteger(part.msgId)) continue;
      const chat = part.chat && part.chat.id ? part.chat : mainChannel;
      const key = channelKey(chat);
      const group = groups.get(key) || { key, chat, entries: [] };
      group.entries.push({ part, chat });
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

async function fetchMessagesBatch(
  client: MigrationClient,
  chat: ChatRef,
  ids: number[],
  sleepFn: (ms: number) => Promise<void>,
  log: (...args: unknown[]) => void
): Promise<Map<number, RawMessageLike>> {
  const resultMap = new Map<number, RawMessageLike>();
  const req = chat.type === 'channel'
    ? new Api.channels.GetMessages({
      channel: new Api.InputChannel({ channelId: bigIntOf(chat.id!), accessHash: bigIntOf(chat.hash || 0) }),
      id: ids as unknown as Api.TypeInputMessage[],
    })
    : new Api.messages.GetMessages({ id: ids as unknown as Api.TypeInputMessage[] });

  const response = await invokeWithFloodBackoff(() => client.invoke(req), sleepFn, log) as { messages?: RawMessageLike[] };
  for (const msg of response.messages || []) {
    if (msg && typeof msg.id === 'number') resultMap.set(msg.id, msg);
  }
  return resultMap;
}

function generateRandomId(): BigIntLike {
  const hex = crypto.randomBytes(8).toString('hex');
  return bigIntOf(BigInt('0x' + hex).toString());
}

function extractForwardedMessage(response: unknown): { id: number; ttlPeriod: number } | null {
  if (!response || typeof response !== 'object') return null;
  const updates = (response as { updates?: Array<{ message?: RawMessageLike; id?: unknown }> }).updates;
  if (!Array.isArray(updates)) return null;
  for (const upd of updates) {
    if (upd.message && typeof upd.message.id === 'number') {
      const ttl = typeof upd.message.ttlPeriod === 'number' ? upd.message.ttlPeriod : 0;
      return { id: upd.message.id, ttlPeriod: ttl };
    }
  }
  for (const upd of updates) {
    if (typeof upd.id === 'number') return { id: upd.id, ttlPeriod: 0 };
  }
  return null;
}

async function cloneMessageWithoutTtl(
  client: MigrationClient,
  chat: ChatRef,
  msgId: number,
  sleepFn: (ms: number) => Promise<void>,
  log: (...args: unknown[]) => void
): Promise<number> {
  const peer = peerForChat(chat);
  const req = new Api.messages.ForwardMessages({
    fromPeer: peer,
    id: [msgId],
    randomId: [generateRandomId()],
    toPeer: peer,
    dropAuthor: true,
    silent: true,
  });
  const response = await invokeWithFloodBackoff(() => client.invoke(req), sleepFn, log);
  const cloned = extractForwardedMessage(response);
  if (!cloned) throw new Error(`ForwardMessages não retornou novo msgId para ${msgId}`);
  if (cloned.ttlPeriod > 0) {
    throw new Error(`Mensagem clonada ${cloned.id} ainda possui ttlPeriod=${cloned.ttlPeriod}s. Desative o Auto-Delete antes de migrar.`);
  }
  return cloned.id;
}

function formatExpiration(msg: RawMessageLike): string {
  if (typeof msg.date !== 'number' || typeof msg.ttlPeriod !== 'number') return 'desconhecido';
  return new Date((msg.date + msg.ttlPeriod) * 1000).toISOString();
}

async function deleteMigratedOldMessages(
  client: MigrationClient,
  oldMessages: OldMessageRef[],
  batchSize: number,
  sleepFn: (ms: number) => Promise<void>,
  log: (...args: unknown[]) => void
): Promise<number> {
  const byChannel = new Map<string, { chat: ChatRef; ids: number[] }>();
  for (const item of oldMessages) {
    if (item.chat.type !== 'channel') continue;
    const key = channelKey(item.chat);
    const bucket = byChannel.get(key) || { chat: item.chat, ids: [] };
    bucket.ids.push(item.msgId);
    byChannel.set(key, bucket);
  }

  let deleted = 0;
  for (const { chat, ids } of byChannel.values()) {
    const uniqueIds = [...new Set(ids)];
    const channel = new Api.InputChannel({ channelId: bigIntOf(chat.id!), accessHash: bigIntOf(chat.hash || 0) });
    for (let i = 0; i < uniqueIds.length; i += batchSize) {
      const slice = uniqueIds.slice(i, i + batchSize);
      await invokeWithFloodBackoff(
        () => client.invoke(new Api.channels.DeleteMessages({ channel, id: slice })),
        sleepFn,
        log
      );
      deleted += slice.length;
    }
  }
  return deleted;
}

/**
 * Inspects and optionally migrates Telegram messages with `ttlPeriod > 0` by cloning
 * them server-side (`ForwardMessages`), updating `part.msgId` in `IndexStore`, saving
 * atomically, running `backupIndexFn`, and only then deleting old messages if `deleteOld` is set.
 */
export async function migrateTtlMessages(params: MigrateParams): Promise<MigrateReport> {
  const log = params.log || console.log;
  const sleepFn = params.sleepFn || defaultSleep;
  const batchSize = Math.max(1, Math.min(100, params.batchSize || 100));

  if (params.apply && !params.confirmAppClosed) {
    throw new Error('Modo --apply bloqueado: passe --confirm-app-closed após fechar o TeleVault.');
  }

  const groups = collectChannelGroups(params.index, params.mainChannel);
  const oldToDelete: OldMessageRef[] = [];
  let totalParts = 0;
  let expiringCount = 0;
  let migratedCount = 0;
  let skippedCount = 0;

  for (const group of groups) {
    totalParts += group.entries.length;
    const uniqueIds = [...new Set(group.entries.map((e) => e.part.msgId))];
    const msgMap = new Map<number, RawMessageLike>();

    for (let i = 0; i < uniqueIds.length; i += batchSize) {
      const batch = uniqueIds.slice(i, i + batchSize);
      const fetched = await fetchMessagesBatch(params.client, group.chat, batch, sleepFn, log);
      for (const [id, msg] of fetched) msgMap.set(id, msg);
    }

    for (const entry of group.entries) {
      const msg = msgMap.get(entry.part.msgId);
      const ttl = msg && typeof msg.ttlPeriod === 'number' ? msg.ttlPeriod : 0;
      if (ttl <= 0) {
        skippedCount++;
        continue;
      }
      expiringCount++;
      if (!params.apply) {
        log(`[dry-run] canal=${group.key} msgId=${entry.part.msgId} ttl=${ttl}s expira=${formatExpiration(msg!)}`);
        continue;
      }
      const oldId = entry.part.msgId;
      const newId = await cloneMessageWithoutTtl(params.client, group.chat, oldId, sleepFn, log);
      entry.part.msgId = newId;
      params.index.rev++;
      migratedCount++;
      oldToDelete.push({ chat: group.chat, msgId: oldId });
    }
  }

  let backupMsgId: number | null = null;
  let deletedCount = 0;
  if (params.apply && migratedCount > 0) {
    params.index.saveNow();
    await params.index.flushSave();
    backupMsgId = await params.backupIndexFn(params.index.toJSON());
    if (params.deleteOld) {
      deletedCount = await deleteMigratedOldMessages(params.client, oldToDelete, batchSize, sleepFn, log);
    }
  }

  return {
    dryRun: !params.apply,
    totalParts,
    expiringCount,
    migratedCount,
    skippedCount,
    deletedCount,
    backupMsgId,
  };
}

export interface LoadedMigrationConfig {
  apiId: number;
  apiHash: string;
  session: string;
  channel: { id?: string; hash?: string } | undefined;
  masterKey: Buffer | null;
}

export interface ElectronAppLike {
  getPath(name: 'appData' | 'userData'): string;
  setName(name: string): void;
  setPath(name: 'userData', value: string): void;
  whenReady(): Promise<void>;
  exit(exitCode?: number): void;
}

export interface LoadConfigDeps {
  isElectron?: boolean;
  userDataDir?: string;
  electronApp?: ElectronAppLike;
  whenReady?: () => Promise<void>;
  loadElectronConfig?: (configPath: string) => { data: Record<string, unknown> };
  readPlainFile?: (configPath: string) => Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}

/** Converts a decrypted `masterKey` (Buffer, 64-char hex, or base64) into a 32-byte Buffer. */
export function parseMasterKey(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw.length === 32 ? raw : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const decoded = Buffer.from(trimmed, 'base64');
  return decoded.length === 32 ? decoded : null;
}

function readPlainConfig(configPath: string): Record<string, unknown> {
  if (!fs.existsSync(configPath)) throw new Error(`Arquivo de configuração não encontrado: ${configPath}`);
  return JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
}

async function awaitElectronReady(deps: LoadConfigDeps): Promise<void> {
  const electronApp = deps.electronApp ?? (
    deps.whenReady ? null : (require('electron') as { app: ElectronAppLike }).app
  );
  if (electronApp) {
    electronApp.setName('TeleVault');
    const userData = deps.userDataDir || path.join(electronApp.getPath('appData'), 'TeleVault');
    electronApp.setPath('userData', userData);
  }
  if (deps.whenReady) {
    await deps.whenReady();
    return;
  }
  await electronApp!.whenReady();
}

async function resolveRawConfig(configPath: string, deps: LoadConfigDeps): Promise<Record<string, unknown>> {
  const isElectron = deps.isElectron ?? Boolean(process.versions.electron);
  if (!isElectron) {
    return deps.readPlainFile ? deps.readPlainFile(configPath) : readPlainConfig(configPath);
  }
  await awaitElectronReady(deps);
  if (deps.loadElectronConfig) return deps.loadElectronConfig(configPath).data;
  const { loadConfig } = require('../src/main/config-store') as typeof import('../src/main/config-store');
  return loadConfig(configPath).data;
}

/**
 * Loads TeleVault config, using Electron `safeStorage` (`loadConfig` after `app.whenReady()`)
 * when running under Electron, or plain JSON + env vars when running under plain Node.js.
 */
export async function loadMigrationConfig(
  configPath: string,
  deps: LoadConfigDeps = {}
): Promise<LoadedMigrationConfig> {
  const raw = await resolveRawConfig(configPath, deps);
  const env = deps.env ?? process.env;
  return {
    apiId: Number(raw.apiId || env.TELEVAULT_API_ID || 0),
    apiHash: String(raw.apiHash || env.TELEVAULT_API_HASH || ''),
    session: String(raw.session || env.TELEVAULT_SESSION || ''),
    channel: raw.channel as { id?: string; hash?: string } | undefined,
    masterKey: parseMasterKey(raw.masterKey ?? env.TELEVAULT_MASTER_KEY),
  };
}

/** Exits Electron immediately when running under Electron so piped CLI runs never hang. */
export function exitElectronIfActive(
  exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0,
  deps: { isElectron?: boolean; electronApp?: Pick<ElectronAppLike, 'exit'> } = {}
): void {
  const isElectron = deps.isElectron ?? Boolean(process.versions.electron);
  if (!isElectron) return;
  try {
    const electronApp = deps.electronApp ?? (require('electron') as { app: Pick<ElectronAppLike, 'exit'> }).app;
    electronApp.exit(exitCode);
  } catch {}
}

/** CLI entry point for standalone execution. */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    const opts = parseCliArgs(argv);
    const loaded = await loadMigrationConfig(opts.configPath, {
      userDataDir: opts.hasCustomDataDir ? opts.dataDir : undefined,
    });

    if (!loaded.apiId || !loaded.apiHash || !loaded.session || !loaded.channel?.id) {
      throw new Error('Configuração incompleta (apiId/apiHash/session/channel).');
    }

    const index = new IndexStore(opts.indexPath);
    if (!index.load()) throw new Error(`Índice não encontrado ou inválido: ${opts.indexPath}`);

    const tg = new TelegramStorage({ apiId: loaded.apiId, apiHash: loaded.apiHash, session: loaded.session, log: console.log });
    await tg.connect();
    try {
      await tg.ensureChannel(loaded.channel);
      if (opts.apply && tg.peer) {
        await ensureNoAutoDelete(tg.client, tg.peer, console.log);
      }
      const report = await migrateTtlMessages({
        client: tg.client,
        index,
        mainChannel: { type: 'channel', id: loaded.channel.id, hash: loaded.channel.hash },
        apply: opts.apply,
        confirmAppClosed: opts.confirmAppClosed,
        deleteOld: opts.deleteOld,
        batchSize: opts.batchSize,
        backupIndexFn: (json) => tg.backupIndex(json, os.tmpdir(), loaded.masterKey),
        log: console.log,
      });
      console.log('Relatório de migração TTL:', JSON.stringify(report));
    } finally {
      await tg.disconnect();
    }
  } finally {
    exitElectronIfActive(typeof process.exitCode === 'number' ? process.exitCode : 0);
  }
}

if (require.main === module) {
  runCli().catch((err: unknown) => {
    console.error('Erro na migração TTL:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
