'use strict';
// Chunked upload pipeline: per-lane pacing, retries, parallel workers and media send.
import fs = require('node:fs');
import crypto = require('node:crypto');
import path = require('node:path');
import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import { TelegramStorage } from './storage';
import { MediaDcConnectionPool } from './media-dc-pool';
import type { RateLimitPriority } from '../chunk-rate-limiter';
import { ByteTokenBucket } from '../byte-token-bucket';
import { BotPool } from './bot-pool';
import type { BotLease, BotPoolEntry } from './bot-pool';
import { BotSessionManager, BOT_ADMIN_ERR_RE } from './bot-sessions';
import { getFloodWaitSeconds, isPermanentBotAuthError } from './bot-errors';
import { computeFileHandleSha256 } from './upload-part-checkpoint';
import type { PartCheckpointTracker } from './upload-part-checkpoint';
import type { PublicationRecord, UploadPublicationJournal } from './upload-publication-journal';
import type { TgMessage, UploadStats, UploadState, UploadCtx, ChatRef } from './protocol';
import type { IsCancelledFn } from '../webdav/types';
import {
  UPLOAD_PART_SIZE,
  UPLOAD_MAX_PARTS,
  LARGE_FILE_THRESHOLD,
  KB,
  TRANSIENT_NET_RE,
  TRANSIENT_MEDIA_RE,
  SESSION_REVOKED_RE,
  abortUploadError,
  isAbortError,
  raceCancel,
  sleepCancelable,
  partCacheScope,
} from './protocol';
import {
  SLOW_PART_MS, PART_SEND_TIMEOUT_MS, PROGRESS_HEARTBEAT_MS, partLabel, deriveDeterministicFileId,
  sendPartWithTimeout, acquireOwnerLane, releaseOwnerLane, resolveOwnerPeer,
  extractTelegramErrorText, describeTelegramError, prefetchNextSlice, takeSlice, waitPausedCancelable,
  startProgressHeartbeat, observeSlowPhase,
} from './upload-helpers';
import { normalizePartSizeKib, VALID_PART_SIZES_KIB } from '../tuning';

const PREFETCH_BUFFERS = new WeakMap<UploadCtx, Map<number, Promise<Buffer>>>();
const PART_RESUME_STATE = new WeakMap<UploadCtx, { completed: Set<number>; tracker: PartCheckpointTracker | null }>();
interface ActivePartRpc {
  startedAtMs: number;
  pending: boolean;
}

const ACTIVE_PART_RPC_LIMIT = 4096;
const ACTIVE_PART_RPCS = new Map<string, Map<string, ActivePartRpc>>();
let activePartRpcCount = 0;

function updateActivePartRpc(
  transportKey: string,
  rpcId: string,
  event: 'started' | 'pending' | 'timeout' | 'settled' | 'settled-after-timeout' | 'settled-after-abandon',
  nowMs: number,
): { count: number; oldestAgeMs: number } {
  let transport = ACTIVE_PART_RPCS.get(transportKey);
  if (event === 'started') {
    if (activePartRpcCount < ACTIVE_PART_RPC_LIMIT) {
      if (!transport) {
        transport = new Map();
        ACTIVE_PART_RPCS.set(transportKey, transport);
      }
      transport.set(rpcId, { startedAtMs: nowMs, pending: false });
      activePartRpcCount += 1;
    }
  } else if (transport) {
    const record = transport.get(rpcId);
    if (event === 'pending' && record) {
      record.pending = true;
    } else if (
      (event === 'settled' || event === 'settled-after-timeout' || event === 'settled-after-abandon')
      && record
    ) {
      transport.delete(rpcId);
      activePartRpcCount = Math.max(0, activePartRpcCount - 1);
      if (transport.size === 0) ACTIVE_PART_RPCS.delete(transportKey);
    }
  }
  transport = ACTIVE_PART_RPCS.get(transportKey);
  if (!transport || transport.size === 0) return { count: 0, oldestAgeMs: 0 };
  let oldestStartedAt = nowMs;
  for (const record of transport.values()) {
    if (record.startedAtMs < oldestStartedAt) oldestStartedAt = record.startedAtMs;
  }
  return {
    count: transport.size,
    oldestAgeMs: Math.max(0, nowMs - oldestStartedAt),
  };
}

export const FLOOD_WAIT_MAX_MS = 60_000;
export const PART_RETRY_BASE_MS = 500;
export const PART_RETRY_MAX_MS = 15_000;
export const PART_RETRY_JITTER_MS = 250;
export const FILE_WRITE_FAILED_RE = /FILE_WRITE_FAILED/i;

export function computeFloodWaitMs(seconds: number | undefined, maxMs = FLOOD_WAIT_MAX_MS): number {
  const safeSeconds = Math.max(1, typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : 5);
  return Math.min(maxMs, Math.ceil(safeSeconds * 1000));
}

export function computePartRetryBackoffMs(retryIndex: number, random: () => number = Math.random): number {
  const exp = Math.max(0, retryIndex - 1);
  const base = Math.min(PART_RETRY_MAX_MS, PART_RETRY_BASE_MS * (2 ** exp));
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * PART_RETRY_JITTER_MS);
  return Math.min(PART_RETRY_MAX_MS, base + jitter);
}

export function isTransientPartError(errorText: string): boolean {
  return TRANSIENT_NET_RE.test(errorText) || FILE_WRITE_FAILED_RE.test(errorText);
}

function getPrefetchMap(ctx: UploadCtx): Map<number, Promise<Buffer>> {
  let map = PREFETCH_BUFFERS.get(ctx);
  if (!map) {
    map = new Map();
    PREFETCH_BUFFERS.set(ctx, map);
  }
  return map;
}

function fileVersion(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Normalizes Telegram errors (including nested causes) so log lines never carry empty message/code. */
function errorLogFields(error: unknown): string {
  const diagnostic = describeTelegramError(error);
  return `errorMessage=${diagnostic.errorMessage} message=${diagnostic.message} code=${diagnostic.code}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function generatePositiveRandomId(): string {
  const bytes = Buffer.from(generateRandomBytes(8));
  bytes[0] &= 0x7f;
  const value = BigInt(`0x${bytes.toString('hex')}`);
  return (value === 0n ? 1n : value).toString();
}

function primarySessionIdentity(rawSession: string): string {
  // PersistentDcSession appends `::dckeys:...` as secondary media DC keys are negotiated;
  // strip it so same-account media DC caching does not look like an account swap.
  const marker = rawSession.indexOf('::dckeys:');
  return marker >= 0 ? rawSession.slice(0, marker) : rawSession;
}

function publicationOwnerFingerprint(storage: TelegramStorage, owner: BotPoolEntry): string {
  const rawSession = storage.client.session?.save?.() ?? 'session-unavailable';
  const identity = owner.token
    ? `bot:${owner.id}:${owner.token}`
    : `primary:${owner.id}:${primarySessionIdentity(String(rawSession))}`;
  return sha256Hex(identity);
}

function publicationPeerFingerprint(peer: unknown): string {
  const value = peer && typeof peer === 'object' ? peer as Record<string, unknown> : {};
  const identity = ['className', 'channelId', 'chatId', 'userId', 'accessHash']
    .map((key) => `${key}=${value[key] === undefined || value[key] === null ? '' : String(value[key]).trim()}`)
    .join('|');
  return sha256Hex(identity);
}

function isOwnerUnavailableError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'EUPLOADOWNERUNAVAILABLE';
}

function samePartCheckpointRef(
  current: PublicationRecord['partCheckpoint'],
  next: NonNullable<PublicationRecord['partCheckpoint']>,
): boolean {
  return Boolean(current)
    && current!.fileId === next.fileId
    && current!.ownerId === next.ownerId
    && current!.dcId === next.dcId;
}

export async function resolveUploadOwnerAndPublication(
  storage: TelegramStorage,
  getBotPool: () => BotPool,
  journal: UploadPublicationJournal,
  publicationId: string,
  peerFingerprint: string,
  preferredOwnerId: string | undefined,
  randomId: string | undefined,
  isCancelled: (() => boolean) | undefined,
): Promise<{ confirmedMsgId: number } | { botPool: BotPool; owner: BotPoolEntry; publication: PublicationRecord }> {
  const existing = await journal.load(publicationId);
  if (existing && existing.peerFingerprint !== peerFingerprint) {
    throw new Error(`Destino Telegram mudou desde a publicação anterior; recuperação bloqueada: ${publicationId}`);
  }
  if (existing && randomId !== undefined && randomId !== existing.randomId) {
    throw new Error(`randomId explícito diverge do journal de publicação (${randomId} !== ${existing.randomId}): ${publicationId}`);
  }
  if (existing?.state === 'confirmed' && existing.msgId) {
    return { confirmedMsgId: existing.msgId };
  }
  const botPool = getBotPool();
  const requestedOwnerId = existing?.ownerId ?? preferredOwnerId;
  let owner: BotPoolEntry;
  try {
    owner = await raceCancel(botPool.acquireEntry(requestedOwnerId, isCancelled), isCancelled);
  } catch (error) {
    const ownerUnavailable = isOwnerUnavailableError(error);
    const canMigrateFloodedOwner = Boolean(requestedOwnerId) && getFloodWaitSeconds(error) > 0 && (!existing || existing.publicationStatus === 'prepared');
    const permanentOwnerFailure = isPermanentBotAuthError(error) || BOT_ADMIN_ERR_RE.test(extractTelegramErrorText(error));
    const canMigrateInvalidOwner = Boolean(requestedOwnerId) && permanentOwnerFailure && (!existing || existing.publicationStatus === 'prepared');
    const primaryRateLimited = requestedOwnerId === 'primary' && ownerUnavailable && Number((error as { retryAfterMs?: number })?.retryAfterMs) > 0;
    if ((requestedOwnerId === 'primary' && !primaryRateLimited) || (!ownerUnavailable && !canMigrateFloodedOwner && !canMigrateInvalidOwner)) throw error;
    if (existing && existing.publicationStatus !== 'prepared') {
      throw Object.assign(new Error(`Publicação ${publicationId} está em estado ambíguo; journal preservado para reconciliação segura.`), { code: 'EPUBLICATIONAMBIGUOUS', isMediaCommitAmbiguous: true });
    }
    owner = await raceCancel(botPool.acquireEntry(undefined, isCancelled), isCancelled);
    if (existing) {
      const previousCheckpoint = existing.partCheckpoint;
      const migrated = await journal.changeOwner(existing, owner.id, publicationOwnerFingerprint(storage, owner));
      if (previousCheckpoint) {
        await storage._partCheckpointStore?.remove(previousCheckpoint.fileId, previousCheckpoint.ownerId, previousCheckpoint.dcId);
      }
      return { botPool, owner, publication: migrated };
    }
  }
  if (existing) {
    if (publicationOwnerFingerprint(storage, owner) !== existing.ownerFingerprint) {
      botPool.releaseEntry(owner);
      throw new Error(`Identidade da conta Telegram mudou desde a publicação pendente; recuperação bloqueada: ${publicationId}`);
    }
    return { botPool, owner, publication: existing };
  }
  const initialRandomId = randomId ?? generatePositiveRandomId();
  try {
    const publication = await journal.prepare(
      publicationId,
      owner.id,
      initialRandomId,
      publicationOwnerFingerprint(storage, owner),
      peerFingerprint,
    );
    if (randomId !== undefined && publication.randomId !== randomId) {
      botPool.releaseEntry(owner);
      throw new Error(`randomId explícito diverge do journal de publicação (${randomId} !== ${publication.randomId}): ${publicationId}`);
    }
    if (publication.ownerId !== owner.id) {
      botPool.releaseEntry(owner);
      owner = await raceCancel(botPool.acquireEntry(publication.ownerId, isCancelled), isCancelled);
    }
    if (publication.peerFingerprint !== peerFingerprint) {
      botPool.releaseEntry(owner);
      throw new Error(`Destino Telegram mudou durante a preparação; recuperação bloqueada: ${publicationId}`);
    }
    if (publicationOwnerFingerprint(storage, owner) !== publication.ownerFingerprint) {
      botPool.releaseEntry(owner);
      throw new Error(`Identidade da conta Telegram mudou durante a preparação; recuperação bloqueada: ${publicationId}`);
    }
    return { botPool, owner, publication };
  } catch (error) {
    botPool.releaseEntry(owner);
    throw error;
  }
}

declare module './storage' {
  interface TelegramStorage {
    _botPool?: BotPool | null;
    _botTokens?: string[];
    _bots?: Array<{ id: string; name: string; token: string; enabled?: boolean; disabledReason?: string; disabledAt?: number; disabledSource?: 'manual' | 'automatic' }>;
    onBotDisabled?: (botId: string, reason: string) => void;
    _botSessionManager?: BotSessionManager | null;
    _uploadByteBucket?: ByteTokenBucket;
    _progressHeartbeatMs?: number;
    _progressHeartbeatMsFor(): number;
    _uploadByteBucketFor(): ByteTokenBucket;
    _mediaPoolFor(): MediaDcConnectionPool;
    _botSessionManagerFor(): BotSessionManager;
    _botPoolFor(): BotPool;
    validateBot(botId: string): Promise<boolean>;
    _waitForConnectivity?: (isCancelled?: IsCancelledFn) => Promise<void>;
    setConnectivityGate(wait: ((isCancelled?: IsCancelledFn) => Promise<void>) | null): void;
    completePublication(publicationId: string): Promise<void>;
    _readFileSlice(fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer>;
    _recoverPartTransport(botPool: BotPool, entry: BotPoolEntry | undefined, isCancelled?: () => boolean, timeoutMs?: number, label?: string): Promise<void>;
    _sendPartWithRetry(partReq: unknown, state: UploadState, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, onProgress?: (p: number, botName?: string) => void, priority?: RateLimitPriority): Promise<void>;
    _runUploadWorker(ctx: UploadCtx): Promise<void>;
    _uploadParts(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, retainPartCheckpoint?: boolean, priority?: RateLimitPriority): Promise<unknown>;
    _sendMedia(peer: unknown, handle: unknown, caption: string, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, onProgress?: (p: number, botName?: string) => void, randomId?: string, onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>, priority?: RateLimitPriority): Promise<TgMessage>;
    _sendMediaHandleError(e: unknown, pool: MediaDcConnectionPool, isCancelled: (() => boolean) | undefined, attempt: number): Promise<void>;
    _tryParallelUpload(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, retainPartCheckpoint?: boolean, priority?: RateLimitPriority): Promise<unknown>;
    uploadFile(localPath: string, displayName?: string, caption?: string, onProgress?: (p: number, botName?: string) => void, ref?: ChatRef | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, randomId?: string, preferredOwnerId?: string, onOwnerSelected?: (ownerId: string) => Promise<void>, onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>, publicationId?: string, priority?: RateLimitPriority): Promise<{ msgId: number; size: number }>;
  }
}

TelegramStorage.prototype._progressHeartbeatMsFor = function (this: TelegramStorage): number {
  const candidate = Number(this._progressHeartbeatMs);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : PROGRESS_HEARTBEAT_MS;
};

TelegramStorage.prototype._uploadByteBucketFor = function (this: TelegramStorage): ByteTokenBucket {
  if (!this._uploadByteBucket) {
    this._uploadByteBucket = new ByteTokenBucket({
      limitKibPerSec: this.tuning?.uploadLimitKibPerSec ?? 0,
    });
  }
  return this._uploadByteBucket;
};

/** Lazily builds the dedicated upload pool (one sender + N lanes). */
TelegramStorage.prototype._mediaPoolFor = function (this: TelegramStorage): MediaDcConnectionPool {
  if (this._mediaPool) return this._mediaPool;
  const dcId = this.getDcId();
  const t = this.tuning;
  this._mediaPool = new MediaDcConnectionPool({
    client: this.client,
    dcId,
    mainDcId: dcId,
    lanes: t.uploadLanes,
    minIntervalMs: t.minIntervalMs,
    startIntervalMs: t.startIntervalMs,
    maxIntervalMs: t.maxIntervalMs,
    floodIntervalMs: t.floodIntervalMs,
    floodMarginMs: t.floodMarginMs,
    jitterMs: t.jitterMs,
    cooldownMs: t.cooldownMs,
    increaseFactor: t.increaseFactor,
    decayFactor: t.decayFactor,
    decayEvery: t.decayEvery,
    uploadLimitKibPerSec: t.uploadLimitKibPerSec,
    byteBucket: this._uploadByteBucketFor(),
    resolveTimeoutMs: Number(t.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS,
    reconnect: async () => {
      if (typeof this.client.disconnect === 'function') await this.client.disconnect();
      if (typeof this.client.connect === 'function') await this.client.connect();
    },
    log: this.log,
  });
  return this._mediaPool;
};

TelegramStorage.prototype._botSessionManagerFor = function (this: TelegramStorage): BotSessionManager {
  if (this._botSessionManager) return this._botSessionManager;
  this._botSessionManager = new BotSessionManager({
    apiId: this.apiId,
    apiHash: this.apiHash,
    uploadByteBucket: this._uploadByteBucketFor(),
    getTuning: () => this.tuning,
    log: this.log,
    onBotDisabled: (botId, reason) => this.onBotDisabled?.(botId, reason),
  });
  return this._botSessionManager;
};

/** Lazily builds the multi-bot rotation pool with real isolated MTProto bot sessions. */
TelegramStorage.prototype._botPoolFor = function (this: TelegramStorage): BotPool {
  if (this._botPool) return this._botPool;
  const primaryPool = this._mediaPoolFor();
  this._botPool = new BotPool({
    primaryPool,
    primaryClient: this.client,
    tokens: this._botTokens,
    bots: this._bots,
    sessionManager: this._botSessionManagerFor(),
    waitTimeoutMs: Number(this.tuning?.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS,
    log: this.log,
  });
  return this._botPool;
};

TelegramStorage.prototype.validateBot = async function (this: TelegramStorage, botId: string): Promise<boolean> {
  const pool = this._botPoolFor();
  try {
    const entry = await pool.acquireEntry(botId);
    pool.releaseEntry(entry);
    this.log(`[bots] validação concluída: ${entry.name} (${entry.id}).`);
    return true;
  } catch (error) {
    this.log(`[bots] validação não concluída para ${botId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
};

TelegramStorage.prototype.setConnectivityGate = function (this: TelegramStorage, wait: ((isCancelled?: IsCancelledFn) => Promise<void>) | null): void {
  this._waitForConnectivity = wait ?? undefined;
};

TelegramStorage.prototype.completePublication = async function (this: TelegramStorage, publicationId: string): Promise<void> {
  if (!this._publicationJournal) return;
  const record = await this._publicationJournal.load(publicationId);
  if (record?.state !== 'confirmed') {
    throw new Error(`Publicação ainda não confirmada; journal preservado: ${publicationId}`);
  }
  if (record.partCheckpoint) {
    await this._partCheckpointStore?.remove(record.partCheckpoint.fileId, record.partCheckpoint.ownerId, record.partCheckpoint.dcId);
  }
  await this._publicationJournal.acknowledge(publicationId);
};

TelegramStorage.prototype._readFileSlice = async function (this: TelegramStorage, fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const { bytesRead } = await fh.read(buf, offset, len - offset, begin + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== len) throw new Error(`Leitura curta de ${localPath} no offset ${begin}: ${offset}/${len}`);
  return buf;
};

TelegramStorage.prototype._recoverPartTransport = async function (
  this: TelegramStorage,
  botPool: BotPool,
  entry: BotPoolEntry | undefined,
  isCancelled?: () => boolean,
  timeoutMs?: number,
  label = '?',
): Promise<void> {
  const recover = (botPool as unknown as {
    recoverAfterTimeout?: (entry: BotPoolEntry, isCancelled?: () => boolean, timeoutMs?: number) => Promise<void>;
  }).recoverAfterTimeout;
  if (typeof recover !== 'function' || !entry) return;
  if (isCancelled && isCancelled()) throw abortUploadError();
  try {
    await recover.call(botPool, entry, isCancelled, timeoutMs);
  } catch (recoverErr) {
    if (isAbortError(recoverErr) || (isCancelled && isCancelled())) throw abortUploadError();
    this.log(`[upload] recuperacao pos-timeout falhou parte=${label} ${errorLogFields(recoverErr)}`);
  }
};

/** Checks whether an enabled, non-rate-limited alternate bot exists without mutating round-robin state. */
function hasAlternateHealthyBot(botPool: BotPool, currentBotId: string): boolean {
  if (typeof botPool.entries !== 'function') return false;
  const now = Date.now();
  return botPool.entries().some(
    (entry) => !entry.isDisabled && entry.id !== currentBotId && entry.rateLimitedUntil <= now,
  );
}

TelegramStorage.prototype._sendPartWithRetry = async function (
  this: TelegramStorage,
  partReq: unknown,
  state: UploadState,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  onProgress?: (p: number, botName?: string) => void,
  priority: RateLimitPriority = 'normal',
): Promise<void> {
  const botPool = this._botPoolFor();
  let retries = 0;
  let partFloods = 0;
  let rotateFromPrimary = false;
  const stopHeartbeat = startProgressHeartbeat(onProgress && state.totalBytes
    ? () => onProgress(Math.min(1, state.uploaded / (state.totalBytes as number)), state.lastBotName)
    : null, this._progressHeartbeatMsFor());
  try {
    for (;;) {
      if (state.error) throw state.error;
      if (waitIfPaused) await waitPausedCancelable(waitIfPaused, isCancelled);
      if (state.error) throw state.error;
      if (isCancelled && isCancelled()) throw abortUploadError();
      let lease: BotLease | undefined;
      let releaseDirectPool = Boolean(owner);
      const releaseCurrentLease = (): void => {
        if (!lease) return;
        releaseOwnerLane(botPool, lease, releaseDirectPool);
        lease = undefined;
      };
      try {
        const partBytes = (partReq as { bytes?: { length?: number } } | null)?.bytes?.length;
        if (priority === 'high' && owner) {
          releaseDirectPool = true;
          lease = { bot: owner, lane: await owner.pool.acquire(partBytes, isCancelled, 'high'), pool: owner.pool };
        } else if (priority === 'high' && !rotateFromPrimary && typeof botPool.primaryEntry === 'function') {
          const primary = botPool.primaryEntry();
          releaseDirectPool = true;
          lease = { bot: primary, lane: await primary.pool.acquire(partBytes, isCancelled, 'high'), pool: primary.pool };
        } else {
          releaseDirectPool = Boolean(owner);
          lease = await observeSlowPhase(
            () => acquireOwnerLane(botPool, owner, partBytes, isCancelled),
            (observation) => this.log(
              `[upload:phase] phase=lane-acquire event=${observation.event} op=${state.correlationId ?? 'unknown'} part=${partLabel(partReq)} bytes=${partBytes ?? 0} owner=${owner?.id ?? 'auto'} dc=${(owner?.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0} elapsedMs=${Math.round(observation.elapsedMs)} outcome=${observation.outcome ?? 'pending'}`,
            ),
          );
        }
        if (state.error) throw state.error;
        if (isCancelled && isCancelled()) throw abortUploadError();
        const sender = await observeSlowPhase(
          () => raceCancel(botPool.senderFor(lease as BotLease, isCancelled), isCancelled),
          (observation) => this.log(
            `[upload:phase] phase=sender-resolve event=${observation.event} op=${state.correlationId ?? 'unknown'} part=${partLabel(partReq)} owner=${lease?.bot.id ?? 'unknown'} dc=${(lease?.bot.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0} lane=${lease?.lane.index ?? '?'} elapsedMs=${Math.round(observation.elapsedMs)} outcome=${observation.outcome ?? 'pending'}`,
          ),
        );
        const tSend = Date.now();
        const timeoutMs = Math.max(10, Number(this.tuning.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
        const request = partReq as { className?: unknown; constructor?: { name?: unknown } };
        const method = typeof request?.className === 'string'
          ? request.className
          : typeof request?.constructor?.name === 'string' ? request.constructor.name : 'upload.SaveFilePart';
        const dcId = (lease.bot.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0;
        const ownerId = lease.bot.id;
        const laneIndex = lease.lane.index;
        const attempt = retries + state.floods + 1;
        const transportKey = `${ownerId}:dc${dcId}`;
        const rpcId = crypto.randomUUID();
        let rpcPendingLogged = false;
        await sendPartWithTimeout(
          sender,
          partReq,
          timeoutMs,
          isCancelled,
          (observation) => {
            const snapshot = updateActivePartRpc(
              transportKey,
              rpcId,
              observation.event,
              Number(process.hrtime.bigint()) / 1_000_000,
            );
            const fields = `op=${state.correlationId ?? 'unknown'} method=${method} part=${partLabel(partReq)} bytes=${partBytes ?? 0} owner=${ownerId} dc=${dcId} lane=${laneIndex} attempt=${attempt} elapsedMs=${Math.round(observation.elapsedMs)} pendingRpcCount=${snapshot.count} oldestRpcAgeMs=${Math.round(snapshot.oldestAgeMs)} outcome=${observation.outcome ?? 'pending'}`;
            if (observation.event === 'pending') {
              rpcPendingLogged = true;
              this.log(`[upload:rpc] event=pending ${fields}`);
            } else if (observation.event === 'timeout') {
              this.log(`[upload:rpc] event=timeout ${fields}`);
            } else if (
              observation.event === 'settled-after-timeout'
              || observation.event === 'settled-after-abandon'
              || (observation.event === 'settled' && rpcPendingLogged)
            ) {
              this.log(`[upload:rpc] event=${observation.event} ${fields}`);
            }
          },
          Math.min(SLOW_PART_MS, Math.max(10, Math.floor(timeoutMs / 2))),
        );
        const sendMs = Date.now() - tSend;
        state.lastBotName = lease.bot.name;
        botPool.reportSuccess(lease.bot.id, lease.pool);
        if (sendMs >= SLOW_PART_MS) this.log(`Parte ${partLabel(partReq)} lenta: ${sendMs}ms (${lease.bot.name} [${lease.bot.id}] lane ${lease.lane.index})`);
        if (retries > 0 || partFloods > 0) {
          this.log(`[upload] parte=${partLabel(partReq)} concluida apos ${retries + partFloods + 1} tentativas latencia=${sendMs}ms floods=${state.floods} retries=${state.retries}`);
        }
        return;
      } catch (e) {
        const err = e as { code?: string; seconds?: number; errorMessage?: string; message?: string; isPartTimeout?: boolean; isTransportTimeout?: boolean } | null;
        const label = partLabel(partReq);
        const attempt = retries + partFloods + 1;
        const errText = extractTelegramErrorText(e);
        const crus = errorLogFields(e);
        const logResumo = () => this.log(`[upload] resumo parte=${label} tentativas=${attempt} floods=${state.floods} retries=${state.retries} ${crus}`);
        const timeoutMs = Math.max(10, Number(this.tuning.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
        if (err?.code === 'ECONNABORTED') {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
          logResumo();
          throw e;
        }
        if (isCancelled && isCancelled()) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
          logResumo();
          throw abortUploadError();
        }
        if (SESSION_REVOKED_RE.test(errText)) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=session-revoked throw=session-revoked ${crus}`);
          logResumo();
          throw e;
        }
        // A timeout only ends our wait; it cannot cancel an MTProto request already
        // written to the socket. SaveFilePart/SaveBigFilePart are idempotent for the
        // same fileId+part, so we invalidate the suspect sender/session, reconnect and
        // resend the SAME part up to the retry ceiling. Visible media (SendMedia) keeps
        // its fail-without-retry ambiguity rule in _sendMedia.
        if (err?.isPartTimeout) {
          const timedOutBot = lease?.bot ?? owner;
          if (++retries < 8) {
            const waitMs = computePartRetryBackoffMs(retries);
            state.retries++;
            this.log(`[upload] parte=${label} tentativa ${attempt} classe=timeout-part-send decisao=retry-recover backoff ${waitMs}ms ${crus}`);
            releaseCurrentLease();
            await this._recoverPartTransport(botPool, timedOutBot, isCancelled, timeoutMs, label);
            await sleepCancelable(waitMs, isCancelled);
            continue;
          }
          // Publish the fatal state before releasing the lane in finally. Workers
          // already queued for a lane must observe it and avoid starting new RPCs.
          state.error = e;
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=timeout-part-send decisao=fail-ambiguous ${crus}`);
          logResumo();
          throw e;
        }
        const floodWaitSeconds = getFloodWaitSeconds(err);
        if (floodWaitSeconds > 0) {
          const floodSeconds = floodWaitSeconds || 1;
          const waitMs = computeFloodWaitMs(floodSeconds);
          const retryAfterSec = Math.ceil(waitMs / 1000);
          partFloods++;
          state.floods++;
          state.floodMs += waitMs;
          const botId = lease ? lease.bot.id : 'primary';
          const botName = lease ? lease.bot.name : 'Principal';
          const laneIdx = lease ? lease.lane.index : '?';
          this.log(`FLOOD na parte ${label} (${botName} [${botId}] lane ${laneIdx}): retry_after=${retryAfterSec}s`);
          botPool.reportFlood(botId, floodSeconds, lease?.pool);
          if (owner && hasAlternateHealthyBot(botPool, botId)) {
            releaseCurrentLease();
            throw Object.assign(new Error(`FLOOD_WAIT na conta ${botId}; migrando a operação para outra conta saudável.`), { code: 'EUPLOADOWNERUNAVAILABLE', retryAfterMs: waitMs });
          }
          if (state.floods >= 8) {
            this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${retryAfterSec}s throw=teto-floods ${crus}`);
            logResumo();
            throw e;
          }
          const activePool = lease?.pool ?? lease?.bot?.pool ?? owner?.pool;
          const gatePausedMs = typeof activePool?.pausedRemainingMs === 'function' ? activePool.pausedRemainingMs() : 0;
          const canRotateImmediately = !owner && hasAlternateHealthyBot(botPool, botId);
          if (canRotateImmediately && priority === 'high') rotateFromPrimary = true;
          const retrySleepMs = canRotateImmediately ? 500 : Math.max(waitMs, Math.min(gatePausedMs, FLOOD_WAIT_MAX_MS));
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${retryAfterSec}s decisao=retry${canRotateImmediately ? '-rotate' : ''} backoff ${Math.round(retrySleepMs)}ms ${crus}`);
          releaseCurrentLease();
          await sleepCancelable(retrySleepMs, isCancelled);
          continue;
        }
        const connected = lease ? (lease.pool ?? lease.bot.pool).isConnected() : true;
        const transportBroken = !connected || Boolean(err?.isTransportTimeout);
        const transient = transportBroken || isTransientPartError(errText);
        const classe = transient ? 'transiente' : 'outro';
        if (transient && ++retries < 8) {
          const brokenBot = lease?.bot ?? owner;
          const waitMs = computePartRetryBackoffMs(retries);
          state.retries++;
          this.log(`[upload] parte=${label} tentativa ${retries}/8 classe=${classe} decisao=retry backoff ${waitMs}ms ${crus}`);
          releaseCurrentLease();
          if (transportBroken) {
            await this._recoverPartTransport(botPool, brokenBot, isCancelled, timeoutMs, label);
          }
          await sleepCancelable(waitMs, isCancelled);
          continue;
        }
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=${classe} throw=final ${crus}`);
        logResumo();
        throw e;
      } finally {
        releaseCurrentLease();
      }
    }
  } finally {
    stopHeartbeat();
  }
};

TelegramStorage.prototype._runUploadWorker = async function (this: TelegramStorage, ctx: UploadCtx): Promise<void> {
  const prefetched = getPrefetchMap(ctx);
  const resumeState = PART_RESUME_STATE.get(ctx);
  while (!ctx.state.error) {
    let partIdx = ctx.state.next;
    try {
      if (ctx.waitIfPaused) await waitPausedCancelable(ctx.waitIfPaused, ctx.isCancelled);
      if (ctx.isCancelled && ctx.isCancelled()) throw abortUploadError();
      partIdx = ctx.state.next++;
      if (partIdx >= ctx.partCount) return;
      if (resumeState && resumeState.completed.has(partIdx)) {
        ctx.state.uploaded += Math.min(ctx.partSize, ctx.size - partIdx * ctx.partSize);
        if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size));
        continue;
      }
      const currentRead = takeSlice(this, ctx, prefetched, partIdx);
      prefetchNextSlice(this, ctx, prefetched, partIdx + 1);
      const expectedBytes = Math.min(ctx.partSize, ctx.size - partIdx * ctx.partSize);
      const bytes = await observeSlowPhase(
        () => currentRead,
        (observation) => this.log(
          `[upload:phase] phase=local-read event=${observation.event} op=${ctx.state.correlationId ?? 'unknown'} part=${partIdx}/${ctx.partCount} bytes=${expectedBytes} owner=${ctx.owner?.id ?? 'auto'} elapsedMs=${Math.round(observation.elapsedMs)} outcome=${observation.outcome ?? 'pending'}`,
        ),
      );
      if (ctx.waitIfPaused) await waitPausedCancelable(ctx.waitIfPaused, ctx.isCancelled);
      if (ctx.isCancelled && ctx.isCancelled()) throw abortUploadError();
      const req = ctx.isLarge
        ? new Api.upload.SaveBigFilePart({ fileId: ctx.fileId, filePart: partIdx, fileTotalParts: ctx.partCount, bytes })
        : new Api.upload.SaveFilePart({ fileId: ctx.fileId, filePart: partIdx, bytes });
      await this._sendPartWithRetry(req, ctx.state, ctx.isCancelled, ctx.waitIfPaused, ctx.owner, ctx.onProgress, ctx.priority);
      if (resumeState && resumeState.tracker) await resumeState.tracker.markCompleted(partIdx);
      ctx.state.uploaded += bytes.length;
      if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size), ctx.state.lastBotName);
    } catch (e) {
      this.log(`[upload] worker falhou parte=${partIdx}/${ctx.partCount} classe=erro ${errorLogFields(e)} arquivo=${ctx.localPath}`);
      ctx.state.error = e;
    }
  }
};

TelegramStorage.prototype._uploadParts = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number, botName?: string) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  retainPartCheckpoint = false,
  priority: RateLimitPriority = 'normal',
): Promise<unknown> {
  const t0 = Date.now();
  const botPool = this._botPoolFor();
  const isLarge = size > LARGE_FILE_THRESHOLD;
  const configuredPartSize = normalizePartSizeKib(this.tuning.partSizeKib) * KB;
  const requestedPartSize = isLarge ? configuredPartSize : Math.min(UPLOAD_PART_SIZE, configuredPartSize);
  let partSize = requestedPartSize;
  if (Math.ceil(size / partSize) > UPLOAD_MAX_PARTS) {
    const requiredPartSize = Math.ceil(size / UPLOAD_MAX_PARTS);
    const upgradedKib = VALID_PART_SIZES_KIB.find((kib) => kib * KB >= Math.max(requiredPartSize, requestedPartSize));
    if (upgradedKib === undefined) {
      throw new Error(`Arquivo excede o limite do Telegram de ${UPLOAD_MAX_PARTS} partes.`);
    }
    partSize = upgradedKib * KB;
  }
  const partCount = Math.max(1, Math.ceil(size / partSize));
  const workerCount = Math.min(partCount, owner ? owner.pool.laneCount : botPool.laneCount);
  this.log(`Upload iniciado: ${name} (${(size / KB).toFixed(0)} KiB, ${partCount} parte(s) de ${(partSize / KB).toFixed(0)} KiB, ${workerCount} worker(s))`);

  const cpStore = this._partCheckpointStore;
  const trackParts = Boolean(cpStore && cpStore.shouldTrack(size));
  const fh = await fs.promises.open(localPath, 'r');
  let initialVersion = '';
  const ownerId = owner?.id ?? 'primary';
  const dcId = Number((owner?.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0) || 0;
  let fileId: UploadCtx['fileId'] | undefined = undefined;
  let contentSha256 = '';
  let completed = new Set<number>();
  let tracker: PartCheckpointTracker | null = null;
  let state: UploadState | null = null;
  let ctx: UploadCtx | null = null;
  let fileChanged = false;
  const stopHeartbeat = startProgressHeartbeat(onProgress ? () => {
    const uploaded = state ? state.uploaded : 0;
    onProgress(Math.min(1, size > 0 ? uploaded / size : 0), state?.lastBotName ?? owner?.name);
  } : null, this._progressHeartbeatMsFor());

  try {
    const initialStat = await fh.stat({ bigint: true });
    initialVersion = fileVersion(initialStat);
    if (initialStat.size !== BigInt(size)) {
      throw new Error(`Arquivo mudou antes do upload: tamanho esperado=${size}, atual=${initialStat.size}`);
    }
    if (trackParts) {
      contentSha256 = await computeFileHandleSha256(fh, size);
      if (fileVersion(await fh.stat({ bigint: true })) !== initialVersion) {
        throw new Error('Arquivo foi alterado durante o cálculo do hash; upload cancelado.');
      }
    }
    const randomFileId = (): UploadCtx['fileId'] => readBigIntFromBuffer(generateRandomBytes(8), true, true);
    const deterministicFileId = trackParts
      ? deriveDeterministicFileId(contentSha256, name, size, partSize, ownerId, dcId)
      : randomFileId();
    const resume = trackParts
      ? await cpStore!.prepareResume({ fileId: deterministicFileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId })
      : { completedParts: new Set<number>(), rejected: false };
    // A rejected checkpoint must never share its server-side part set: the fresh
    // upload uses a random fileId instead of the deterministic one.
    fileId = resume.rejected ? randomFileId() : deterministicFileId;
    completed = resume.completedParts;
    tracker = trackParts
      ? cpStore!.createTracker({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId, completedParts: completed })
      : null;

    state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, correlationId: crypto.randomUUID(), lastBotName: owner?.name, totalBytes: size };
    ctx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress, isCancelled, waitIfPaused, owner, priority };
    if (tracker) PART_RESUME_STATE.set(ctx, { completed, tracker });
    await Promise.allSettled(Array.from({ length: workerCount }, () => this._runUploadWorker(ctx!)));

    fileChanged = fileVersion(await fh.stat({ bigint: true })) !== initialVersion;
    if (trackParts && await computeFileHandleSha256(fh, size) !== contentSha256) fileChanged = true;
    if (fileChanged) {
      if (tracker) await cpStore!.remove(fileId.toString(), ownerId, dcId);
      throw new Error('Arquivo foi alterado durante o upload; checkpoint invalidado e envio precisa ser reiniciado.');
    }
    if (state.error) {
      if (tracker) await tracker.flush().catch((flushErr) => {
        this.log(`[upload] flush de checkpoint falhou durante erro primario arquivo=${localPath} erro=${flushErr instanceof Error ? flushErr.message : String(flushErr)}`);
      });
      throw state.error;
    }
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (tracker) await tracker.finish(retainPartCheckpoint);
  } catch (error) {
    try {
      fileChanged = initialVersion !== '' && fileVersion(await fh.stat({ bigint: true })) !== initialVersion;
      if (trackParts && tracker && !fileChanged) {
        fileChanged = await computeFileHandleSha256(fh, size) !== contentSha256;
      }
    } catch {
      // If the descriptor cannot be inspected or re-hashed, invalidate resume state conservatively.
      fileChanged = trackParts && tracker !== null;
    }
    if (fileChanged && tracker && fileId !== undefined) {
      await cpStore!.remove(fileId.toString(), ownerId, dcId).catch((removeErr) => {
        this.log(`[upload] checkpoint nao pode ser invalidado apos mutacao arquivo=${localPath} erro=${removeErr instanceof Error ? removeErr.message : String(removeErr)}`);
      });
    }
    throw error;
  } finally {
    stopHeartbeat();
    if (ctx) {
      PREFETCH_BUFFERS.delete(ctx);
      PART_RESUME_STATE.delete(ctx);
    }
    await fh.close().catch((closeErr) => {
      if (state?.error) {
        this.log(`[upload] close do arquivo falhou durante erro primario arquivo=${localPath} erro=${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      }
    });
  }
  if (fileId === undefined || !state) throw new Error('Estado interno do upload incompleto.');
  if (stats) {
    Object.assign(stats, {
      partSize,
      partCount,
      floods: state.floods,
      floodMs: state.floodMs,
      reenvios: state.retries,
      partesMs: Date.now() - t0,
    });
  }
  return isLarge
    ? new Api.InputFileBig({ id: fileId, parts: partCount, name })
    : new Api.InputFile({ id: fileId, parts: partCount, name, md5Checksum: '' });
};

TelegramStorage.prototype._sendMedia = async function (
  this: TelegramStorage,
  peer: unknown,
  handle: unknown,
  caption: string,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  onProgress?: (p: number, botName?: string) => void,
  randomId?: string,
  onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>,
  priority: RateLimitPriority = 'normal',
): Promise<TgMessage> {
  const pool = owner ? owner.pool : this._mediaPoolFor();
  const client = owner?.client ?? this.client;
  let lastProgress = 0;
  const reportProgress = (fraction: number): void => {
    lastProgress = Math.max(0, Math.min(1, fraction));
    if (onProgress) onProgress(lastProgress, owner?.name);
  };
  const stopHeartbeat = startProgressHeartbeat(onProgress ? () => {
    onProgress(lastProgress, owner?.name);
  } : null, this._progressHeartbeatMsFor());
  try {
    for (let attempt = 0; ; attempt++) {
      if (waitIfPaused) await waitPausedCancelable(waitIfPaused, isCancelled);
      if (isCancelled && isCancelled()) throw abortUploadError();
      try {
        const mediaBytes = typeof (handle as { size?: unknown })?.size === 'number' ? (handle as { size: number }).size : 0;
        const msg = await pool.run(() => {
          if (isCancelled && isCancelled()) throw abortUploadError();
          return client.sendFile(peer, { file: handle, caption, forceDocument: true, workers: pool.laneCount, progressCallback: onProgress ? (p: number) => reportProgress(Number(p)) : undefined, ...(randomId ? { randomId } : {}), ...(onPublicationState ? { onPublicationState } : {}) });
        }, mediaBytes, isCancelled, priority);
        pool.notifySuccess();
        if (attempt > 0) this.log(`[upload:media] concluida apos ${attempt + 1} tentativas`);
        return msg;
      } catch (e) {
        await this._sendMediaHandleError(e, pool, isCancelled, attempt);
      }
    }
  } finally {
    stopHeartbeat();
  }
};

TelegramStorage.prototype._sendMediaHandleError = async function (
  this: TelegramStorage,
  e: unknown,
  pool: MediaDcConnectionPool,
  isCancelled: (() => boolean) | undefined,
  attempt: number,
): Promise<void> {
  const err = e as { errorMessage?: string; seconds?: number; code?: string; message?: string };
  const crus = errorLogFields(e);
  if (isCancelled && isCancelled()) {
    this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=cancelado throw=cancelado ${crus}`);
    const cancelled = abortUploadError();
    if ((err as { isMediaCommitAmbiguous?: boolean }).isMediaCommitAmbiguous) {
      Object.assign(cancelled, { isMediaCommitAmbiguous: true });
    }
    throw cancelled;
  }
  const msg = extractTelegramErrorText(e);
  if (SESSION_REVOKED_RE.test(msg)) {
    this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=session-revoked throw=session-revoked ${crus}`);
    throw e;
  }
  const floodSeconds = getFloodWaitSeconds(err);
  const isFlood = floodSeconds > 0;
  if (isFlood) {
    pool.notifyFlood(floodSeconds);
    if (attempt >= 5) {
      this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood throw=teto ${crus}`);
      throw e;
    }
    this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood decisao=retry ${crus}`);
    return;
  }
  if (/TIMEOUT|ECONNRESET|ECONNABORTED|EPIPE|closed|disconnect|socket hang up/i.test(msg)) {
    // SendMedia may have committed the message before its response was lost.
    // Retrying with a fresh randomId can create a duplicate visible message.
    this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=resultado-ambiguo decisao=fail-sem-retry ${crus}`);
    const ambiguousError = e instanceof Error ? e : new Error(msg || String(e));
    Object.assign(ambiguousError, { isMediaCommitAmbiguous: true });
    throw ambiguousError;
  }
  if (!TRANSIENT_MEDIA_RE.test(msg) || attempt >= 5) {
    this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=${TRANSIENT_MEDIA_RE.test(msg) ? 'transiente' : 'outro'} throw=final ${crus}`);
    throw e;
  }
  const waitMs = 1000 * (attempt + 1);
  this.log(`Envio da mídia falhou (tentativa ${attempt + 1}), repetindo em ${Math.round(waitMs / 1000)}s:`, msg || err.message);
  this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=transiente decisao=retry backoff ${waitMs}ms ${crus}`);
  await sleepCancelable(waitMs, isCancelled);
};

TelegramStorage.prototype._tryParallelUpload = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number, botName?: string) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  retainPartCheckpoint = false,
  priority: RateLimitPriority = 'normal',
): Promise<unknown> {
  try {
    return await this._uploadParts(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused, owner, retainPartCheckpoint, priority);
  } catch (e) {
    const err = e as { code?: string; message?: string; isPartTimeout?: boolean };
    if (err && (err.code === 'ECONNABORTED' || err.isPartTimeout)) throw e;
    const errorText = extractTelegramErrorText(e);
    if (/Request Payload is too big|FILE_PARTS_INVALID|FILE_PART_TOO_BIG|FILE_PART_SIZE_INVALID|FILE_PART_SIZE_CHANGED|FILE_PART_INVALID|excede o limite do Telegram/i.test(errorText)) {
      this.log(`[upload] falha de protocolo não recuperável; fallback desativado: ${errorText}`);
      throw e;
    }
    this.log('Upload paralelo falhou, usando conexão única:', err.message || e);
    return null;
  }
};

TelegramStorage.prototype.uploadFile = async function (
  this: TelegramStorage,
  localPath: string,
  displayName?: string,
  caption?: string,
  onProgress?: (p: number, botName?: string) => void,
  ref?: ChatRef | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  randomId?: string,
  preferredOwnerId?: string,
  onOwnerSelected?: (ownerId: string) => Promise<void>,
  onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>,
  publicationId?: string,
  priority: RateLimitPriority = 'normal',
): Promise<{ msgId: number; size: number }> {
  const waitForTransfer = waitIfPaused ?? (this._waitForConnectivity ? () => this._waitForConnectivity!(isCancelled) : undefined);
  if (waitForTransfer) await waitPausedCancelable(waitForTransfer, isCancelled);
  if (isCancelled && isCancelled()) throw abortUploadError();
  const size = (await fs.promises.stat(localPath)).size;
  const name = displayName || path.basename(localPath);
  const cap = (caption || '').slice(0, 1000);
  const peer = ref ? this._peerFor(ref) : this.peer;
  const stats: UploadStats = {};
  const t0 = Date.now();
  const journal = this._publicationJournal && publicationId ? this._publicationJournal : null;
  let publication: PublicationRecord | null = null;
  let botPool: BotPool;
  let owner: BotPoolEntry;
  if (journal && publicationId) {
    const resolved = await resolveUploadOwnerAndPublication(
      this, () => this._botPoolFor(), journal, publicationId, publicationPeerFingerprint(peer), preferredOwnerId, randomId, isCancelled,
    );
    if ('confirmedMsgId' in resolved) return { msgId: resolved.confirmedMsgId, size };
    botPool = resolved.botPool;
    owner = resolved.owner;
    publication = resolved.publication;
  } else {
    botPool = this._botPoolFor();
    try {
      owner = await raceCancel(botPool.acquireEntry(preferredOwnerId, isCancelled), isCancelled);
    } catch (error) {
      const permanentOwnerFailure = isPermanentBotAuthError(error) || BOT_ADMIN_ERR_RE.test(extractTelegramErrorText(error));
      if (!preferredOwnerId || (!isOwnerUnavailableError(error) && getFloodWaitSeconds(error) <= 0 && !permanentOwnerFailure)) throw error;
      const replacement = typeof botPool.acquireReplacementEntry === 'function'
        ? botPool.acquireReplacementEntry(preferredOwnerId, isCancelled)
        : botPool.acquireEntry(undefined, isCancelled);
      owner = await raceCancel(replacement, isCancelled);
    }
  }
  const effectiveRandomId = publication ? publication.randomId : randomId;
  const journaledOnPublicationState = journal && publication
    ? async (status: 'sending' | 'unknown' | 'confirmed', msgId?: number): Promise<void> => {
        if (status === 'confirmed' && msgId !== undefined && publication) {
          publication = await journal.confirm(publication, msgId);
        } else if (status === 'sending' && publication) {
          publication = await journal.markSending(publication);
        } else if (status === 'unknown' && publication) {
          publication = await journal.markUnknown(publication);
        }
        if (onPublicationState) await onPublicationState(status, msgId);
      }
    : onPublicationState;

  const uploadViaOwner = async (entry: BotPoolEntry): Promise<TgMessage> => {
    if (onOwnerSelected) await onOwnerSelected(entry.id);
    // Persist the selected account before any part upload or SendMedia RPC.
    // A retry of this operation must never rotate to another Telegram account.
    // Resolve o peer do bot ANTES das partes: subir 4000 chunks e só no fim
    // descobrir que a sessão do bot não resolve o canal desperdiça o upload.
    // O resolvePeerForBot devolve o peer primário como fallback legítimo
    // (quem decide é o sendFile do bot) — falha cedo só quando o próprio
    // resolve lança ou devolve nada para um peer presente (mesma rota
    // BOT_ADMIN_ERR_RE que desabilita o bot e retenta via primary).
    const ownerWaitTimeoutMs = Math.max(10, Number(this.tuning?.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
    const targetPeer = await resolveOwnerPeer(entry, this._botSessionManagerFor(), peer, isCancelled, ownerWaitTimeoutMs);
    if (!entry.isPrimary && peer && targetPeer == null) {
      throw Object.assign(new Error('CHANNEL_PRIVATE: peer do canal nao resolvido na sessao do bot'), { errorMessage: 'CHANNEL_PRIVATE' });
    }
    const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats, isCancelled, waitForTransfer, entry, Boolean(journal), priority);
    if (handle && journal && publication && this._partCheckpointStore?.shouldTrack(size)) {
      const uploadedFileId = (handle as { id?: { toString(): string } }).id;
      if (uploadedFileId) {
        const dcId = Number((entry.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0) || 0;
        const nextCheckpoint = { fileId: uploadedFileId.toString(), ownerId: entry.id, dcId };
        if (!samePartCheckpointRef(publication.partCheckpoint, nextCheckpoint)) {
          publication = await journal.attachPartCheckpoint(publication, nextCheckpoint);
        }
      }
    }
    if (waitForTransfer) await waitPausedCancelable(waitForTransfer, isCancelled);
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (!handle) {
      const fallbackFile = new CustomFile(name, size, localPath);
      return this._sendMedia(targetPeer, fallbackFile, cap, isCancelled, waitForTransfer, entry, onProgress, effectiveRandomId, journaledOnPublicationState, priority);
    }
    return this._sendMedia(targetPeer, handle, cap, isCancelled, waitForTransfer, entry, onProgress, effectiveRandomId, journaledOnPublicationState, priority);
  };

  const tMedia = Date.now();
  let msg: TgMessage;
  let ownerReleased = false;
  try {
    msg = await uploadViaOwner(owner);
    if (journal && publication && publication.state !== 'confirmed') {
      publication = await journal.confirm(publication, msg.id);
    }
  } catch (err) {
    botPool.releaseEntry(owner);
    ownerReleased = true;
    const errText = extractTelegramErrorText(err);
    const permanentBotFailure = BOT_ADMIN_ERR_RE.test(errText) || isPermanentBotAuthError(err);
    const floodWaitSeconds = getFloodWaitSeconds(err);
    if (floodWaitSeconds > 0) botPool.reportFlood(owner.id, floodWaitSeconds, owner.pool);
    const ownerUnavailable = isOwnerUnavailableError(err) || (floodWaitSeconds > 0 && hasAlternateHealthyBot(botPool, owner.id));
    if ((err as { isMediaCommitAmbiguous?: boolean })?.isMediaCommitAmbiguous) throw err;
    if (floodWaitSeconds > 0 && !ownerUnavailable) {
      if (journal && publication && publication.publicationStatus === 'sending') publication = await journal.markRejected(publication);
      throw err;
    }
    if ((owner.isPrimary && !ownerUnavailable) || (!permanentBotFailure && !ownerUnavailable)) throw err;
    if (permanentBotFailure) botPool.disableBot(owner.id, errText);
    if (journal && publication && (permanentBotFailure || floodWaitSeconds > 0) && publication.publicationStatus === 'sending') {
      publication = await journal.markRejected(publication);
    }
    const replacementPromise = typeof botPool.acquireReplacementEntry === 'function'
      ? botPool.acquireReplacementEntry(owner.id, isCancelled)
      : botPool.acquireEntry(undefined, isCancelled);
    const replacement = await raceCancel(replacementPromise, isCancelled);
    if (replacement.id === owner.id) {
      botPool.releaseEntry(replacement);
      throw err;
    }
    try {
      if (journal && publication) {
        const previousCheckpoint = publication.partCheckpoint;
        publication = await journal.changeOwner(publication, replacement.id, publicationOwnerFingerprint(this, replacement));
        if (previousCheckpoint) {
          await this._partCheckpointStore?.remove(previousCheckpoint.fileId, previousCheckpoint.ownerId, previousCheckpoint.dcId).catch((rmError) => {
            this.log(`[upload] limpeza do checkpoint órfão do bot falhou: ${rmError instanceof Error ? rmError.message : String(rmError)}`);
          });
        }
      }
      msg = await uploadViaOwner(replacement);
      if (journal && publication && publication.state !== 'confirmed') {
        publication = await journal.confirm(publication, msg.id);
      }
    } finally {
      botPool.releaseEntry(replacement);
    }
  } finally {
    if (!ownerReleased) botPool.releaseEntry(owner);
  }
  const mediaMs = Date.now() - tMedia;
  const totalMs = Date.now() - t0;
  const mb = size / 1048576;
  const rate = totalMs > 0 ? mb / (totalMs / 1000) : 0;
  this.log(`Upload ${name}: ${mb.toFixed(1)} MB em ${(totalMs / 1000).toFixed(1)}s (${rate.toFixed(2)} MB/s) — partes ${stats.partCount || '?'}x${(stats.partSize || 0) / KB}KiB em ${((stats.partesMs || 0) / 1000).toFixed(1)}s, mídia ${(mediaMs / 1000).toFixed(1)}s, flood ${stats.floods || 0}x${((stats.floodMs || 0) / 1000).toFixed(1)}s, reenvios ${stats.reenvios || 0}`);
  this._msgCache.set(`${partCacheScope(ref)}:${msg.id}`, { msg, at: Date.now() });
  return { msgId: msg.id, size };
};