'use strict';
// Chunked upload pipeline: per-lane pacing, retries, parallel workers and media send.
import fs = require('node:fs');
import path = require('node:path');
import crypto = require('node:crypto');
import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { TelegramStorage } from './storage';
import { MediaDcConnectionPool } from './media-dc-pool';
import { ByteTokenBucket } from '../byte-token-bucket';
import { BotPool } from './bot-pool';
import type { BotLease, BotPoolEntry } from './bot-pool';
import { BotSessionManager, BOT_ADMIN_ERR_RE } from './bot-sessions';
import type { PartCheckpointTracker } from './upload-part-checkpoint';
import { createTelegramUploadPlan } from './upload-plan';
import type { TelegramUploadPlan } from './upload-plan';
import { loadRustCore } from '../native/rust-core';
import type { NativeTransferExecutor } from '../native/rust-core';
import type { TgMessage, UploadStats, UploadState, UploadCtx, ChatRef } from './protocol';
import {
  KB,
  TRANSIENT_NET_RE,
  TRANSIENT_MEDIA_RE,
  SESSION_REVOKED_RE,
  abortUploadError,
  sleepCancelable,
  partCacheScope,
} from './protocol';
import {
  SLOW_PART_MS, PART_SEND_TIMEOUT_MS, partLabel,
  sendPartWithTimeout, acquireOwnerLane, releaseOwnerLane, resolveOwnerPeer,
  extractTelegramErrorText, prefetchNextSlice, takeSlice,
} from './upload-helpers';

const PREFETCH_BUFFERS = new WeakMap<UploadCtx, Map<number, Promise<Buffer>>>();
const PART_RESUME_STATE = new WeakMap<UploadCtx, { completed: Set<number>; tracker: PartCheckpointTracker | null }>();
const NATIVE_CHECKPOINT_LOCKS = new Map<string, Promise<void>>();

interface UploadPartsExecutionOptions {
  plan?: TelegramUploadPlan;
  resumedParts?: readonly number[];
  checkpointOwner?: 'typescript' | 'rust';
}

async function withNativeCheckpointLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = NATIVE_CHECKPOINT_LOCKS.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current, () => current);
  NATIVE_CHECKPOINT_LOCKS.set(key, tail);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (NATIVE_CHECKPOINT_LOCKS.get(key) === tail) NATIVE_CHECKPOINT_LOCKS.delete(key);
  }
}

function getPrefetchMap(ctx: UploadCtx): Map<number, Promise<Buffer>> {
  let map = PREFETCH_BUFFERS.get(ctx);
  if (!map) {
    map = new Map();
    PREFETCH_BUFFERS.set(ctx, map);
  }
  return map;
}

declare module './storage' {
  interface TelegramStorage {
    _botPool?: BotPool | null;
    _botTokens?: string[];
    _bots?: Array<{ id: string; name: string; token: string }>;
    _botSessionManager?: BotSessionManager | null;
    _uploadByteBucket?: ByteTokenBucket;
    _uploadByteBucketFor(): ByteTokenBucket;
    _mediaPoolFor(): MediaDcConnectionPool;
    _botSessionManagerFor(): BotSessionManager;
    _botPoolFor(): BotPool;
    _readFileSlice(fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer>;
    _sendPartWithRetry(partReq: unknown, state: UploadState, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<void>;
    _runUploadWorker(ctx: UploadCtx): Promise<void>;
    _uploadParts(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, onPartConfirmed?: (partIndex: number) => void | Promise<void>, executionOptions?: UploadPartsExecutionOptions): Promise<unknown>;
    _sendMedia(peer: unknown, handle: unknown, caption: string, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<TgMessage>;
    _tryParallelUpload(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<unknown>;
    uploadFile(localPath: string, displayName?: string, caption?: string, onProgress?: (p: number, botName?: string) => void, ref?: ChatRef | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<{ msgId: number; size: number }>;
  }
}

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
    log: this.log,
  });
  return this._botPool;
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

TelegramStorage.prototype._sendPartWithRetry = async function (
  this: TelegramStorage,
  partReq: unknown,
  state: UploadState,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
): Promise<void> {
  const botPool = this._botPoolFor();
  let retries = 0;
  for (;;) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    let lease: BotLease | undefined;
    try {
      const partBytes = (partReq as { bytes?: { length?: number } } | null)?.bytes?.length;
      lease = await acquireOwnerLane(botPool, owner, partBytes);
      if (isCancelled && isCancelled()) throw abortUploadError();
      const sender = await botPool.senderFor(lease);
      const tSend = Date.now();
      const timeoutMs = Math.max(10, Number(this.tuning.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
      await sendPartWithTimeout(sender, partReq, timeoutMs);
      const sendMs = Date.now() - tSend;
      state.lastBotName = lease.bot.name;
      botPool.reportSuccess(lease.bot.id);
      if (sendMs >= SLOW_PART_MS) this.log(`Parte ${partLabel(partReq)} lenta: ${sendMs}ms (${lease.bot.name} [${lease.bot.id}] lane ${lease.lane.index})`);
      if (retries > 0 || state.floods > 0) {
        this.log(`[upload] parte=${partLabel(partReq)} concluida apos ${retries + state.floods + 1} tentativas latencia=${sendMs}ms floods=${state.floods} retries=${state.retries}`);
      }
      return;
    } catch (e) {
      const err = e as { code?: string; seconds?: number; errorMessage?: string; message?: string; isPartTimeout?: boolean };
      const label = partLabel(partReq);
      const attempt = retries + state.floods + 1;
      const crus = `errorMessage=${String(err.errorMessage || '')} message=${String(err.message || '')} code=${String(err.code ?? '')}`;
      const logResumo = () => this.log(`[upload] resumo parte=${label} tentativas=${attempt} floods=${state.floods} retries=${state.retries} ${crus}`);
      if (err && err.code === 'ECONNABORTED') {
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
        logResumo();
        throw e;
      }
      if (isCancelled && isCancelled()) {
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
        logResumo();
        throw abortUploadError();
      }
      if (SESSION_REVOKED_RE.test(extractTelegramErrorText(e))) {
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=session-revoked throw=session-revoked ${crus}`);
        logResumo();
        throw e;
      }
      if (err.seconds || err.code === '420') {
        state.floods++;
        state.floodMs += Math.max(1, err.seconds || 5) * 1000;
        const botId = lease ? lease.bot.id : 'primary';
        const botName = lease ? lease.bot.name : 'Principal';
        const laneIdx = lease ? lease.lane.index : '?';
        this.log(`FLOOD na parte ${label} (${botName} [${botId}] lane ${laneIdx}): retry_after=${Math.max(1, err.seconds || 5)}s`);
        botPool.reportFlood(botId, err.seconds || 0);
        if (state.floods >= 8) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${Math.max(1, err.seconds || 5)}s throw=teto-floods ${crus}`);
          logResumo();
          throw e;
        }
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${Math.max(1, err.seconds || 5)}s decisao=retry backoff 500ms ${crus}`);
        await sleepCancelable(500, isCancelled);
        continue;
      }
      const connected = lease ? lease.bot.pool.isConnected() : true;
      const isTimeout = Boolean(err.isPartTimeout);
      const transient = isTimeout || !connected || TRANSIENT_NET_RE.test(extractTelegramErrorText(e));
      const classe = isTimeout ? 'timeout-part-send' : transient ? 'transiente' : 'outro';
      if (transient && ++retries < 8) {
        if (isTimeout) {
          const botLabel = lease ? `${lease.bot.name} (${lease.bot.id})` : 'Principal';
          this.log(`Timeout na parte ${label} em ${botLabel}, retentando (${retries}/8)...`);
        }
        state.retries++;
        this.log(`[upload] parte=${label} tentativa ${retries}/8 classe=${classe} decisao=retry backoff 500ms ${crus}`);
        await sleepCancelable(500, isCancelled);
        continue;
      }
      this.log(`[upload] parte=${label} tentativa ${attempt} classe=${classe} throw=final ${crus}`);
      logResumo();
      throw e;
    } finally {
      if (lease) releaseOwnerLane(botPool, lease, Boolean(owner));
    }
  }
};

TelegramStorage.prototype._runUploadWorker = async function (this: TelegramStorage, ctx: UploadCtx): Promise<void> {
  const prefetched = getPrefetchMap(ctx);
  const resumeState = PART_RESUME_STATE.get(ctx);
  while (!ctx.state.error) {
    if (ctx.waitIfPaused) await ctx.waitIfPaused();
    if (ctx.isCancelled && ctx.isCancelled()) {
      ctx.state.error = abortUploadError();
      return;
    }
    const partIdx = ctx.state.next++;
    if (partIdx >= ctx.partCount) return;
    if (resumeState && resumeState.completed.has(partIdx)) {
      ctx.state.uploaded += Math.min(ctx.partSize, ctx.size - partIdx * ctx.partSize);
      if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size));
      continue;
    }
    try {
      const currentRead = takeSlice(this, ctx, prefetched, partIdx);
      prefetchNextSlice(this, ctx, prefetched, partIdx + 1);
      const bytes = await currentRead;
      if (ctx.waitIfPaused) await ctx.waitIfPaused();
      if (ctx.isCancelled && ctx.isCancelled()) throw abortUploadError();
      const req = ctx.isLarge
        ? new Api.upload.SaveBigFilePart({ fileId: ctx.fileId, filePart: partIdx, fileTotalParts: ctx.partCount, bytes })
        : new Api.upload.SaveFilePart({ fileId: ctx.fileId, filePart: partIdx, bytes });
      await this._sendPartWithRetry(req, ctx.state, ctx.isCancelled, ctx.waitIfPaused, ctx.owner);
      if (resumeState && resumeState.tracker) await resumeState.tracker.markCompleted(partIdx);
      // Expose the transport confirmation only after the remote RPC and local checkpoint succeed.
      if (ctx.onPartConfirmed) await ctx.onPartConfirmed(partIdx);
      ctx.state.uploaded += bytes.length;
      if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size), ctx.state.lastBotName);
    } catch (e) {
      const err = e as { errorMessage?: string; message?: string; code?: string };
      this.log(`[upload] worker falhou parte=${partIdx}/${ctx.partCount} classe=erro code=${String(err.code ?? '')} errorMessage=${String(err.errorMessage || '')} message=${String(err.message || '')} arquivo=${ctx.localPath}`);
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
  onPartConfirmed?: (partIndex: number) => void | Promise<void>,
  executionOptions?: UploadPartsExecutionOptions,
): Promise<unknown> {
  const t0 = Date.now();
  const botPool = this._botPoolFor();
  const cpStore = this._partCheckpointStore;
  const plan = executionOptions?.plan ?? await createTelegramUploadPlan({
    localPath,
    size,
    name,
    configuredPartSizeKib: this.tuning.partSizeKib,
    ownerId: owner?.id ?? 'primary',
    dcId: Number((owner?.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0) || 0,
    checkpointEnabled: Boolean(cpStore && cpStore.shouldTrack(size)),
  });
  const { fileId, isLarge, partSize, partCount } = plan;
  const workerCount = Math.min(partCount, owner ? owner.pool.laneCount : botPool.laneCount);
  this.log(`Upload iniciado: ${name} (${(size / KB).toFixed(0)} KiB, ${partCount} parte(s) de ${(partSize / KB).toFixed(0)} KiB, ${workerCount} worker(s))`);

  const trackParts = plan.trackParts;
  if (executionOptions?.checkpointOwner === 'rust' && (!trackParts || !onPartConfirmed)) {
    throw new Error('Rust checkpoint ownership requires a tracked upload and a durable part confirmation callback');
  }
  const target = {
    fileId: plan.fileIdString,
    totalParts: partCount,
    partBytes: partSize,
    prefixSha256: plan.prefixSha256,
    ownerId: plan.ownerId,
    dcId: plan.dcId,
  };
  const completed = !trackParts
    ? new Set<number>()
    : executionOptions?.checkpointOwner === 'rust'
      ? new Set<number>(executionOptions.resumedParts ?? [])
      : await cpStore!.prepareResume(target);
  if ([...completed].some((index) => !Number.isSafeInteger(index) || index < 0 || index >= partCount)) {
    throw new Error('Rust returned an invalid resumed Telegram part index');
  }
  const tracker = trackParts && executionOptions?.checkpointOwner !== 'rust'
    ? cpStore!.createTracker({ ...target, completedParts: completed })
    : null;

  const fh = await fs.promises.open(localPath, 'r');
  const state: UploadState = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, lastBotName: owner?.name };
  const ctx: UploadCtx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress, isCancelled, waitIfPaused, owner, onPartConfirmed };
  if (trackParts) PART_RESUME_STATE.set(ctx, { completed, tracker });
  try {
    await Promise.allSettled(Array.from({ length: workerCount }, () => this._runUploadWorker(ctx)));
  } finally {
    PREFETCH_BUFFERS.delete(ctx);
    PART_RESUME_STATE.delete(ctx);
    await fh.close().catch((closeErr) => {
      // Logs2 A6: close só loga se falhar DURANTE erro primário (contexto, sem mascarar).
      if (state.error) {
        this.log(`[upload] close do arquivo falhou durante erro primario arquivo=${localPath} erro=${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      }
    });
  }
  if (state.error) {
    if (tracker) await tracker.flush().catch((flushErr) => {
      this.log(`[upload] flush de checkpoint falhou durante erro primario arquivo=${localPath} erro=${flushErr instanceof Error ? flushErr.message : String(flushErr)}`);
    });
    throw state.error;
  }
  if (tracker) await tracker.finish();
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
): Promise<TgMessage> {
  const pool = owner ? owner.pool : this._mediaPoolFor();
  const client = owner?.client ?? this.client;
  for (let attempt = 0; ; attempt++) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    try {
      const mediaBytes = typeof (handle as { size?: unknown })?.size === 'number' ? (handle as { size: number }).size : 0;
      const msg = await pool.run(() => client.sendFile(peer, { file: handle, caption, forceDocument: true }), mediaBytes);
      pool.notifySuccess();
      if (attempt > 0) this.log(`[upload:media] concluida apos ${attempt + 1} tentativas`);
      return msg;
    } catch (e) {
      const err = e as { errorMessage?: string; seconds?: number; code?: string; message?: string };
      const crus = `errorMessage=${String(err.errorMessage || '')} message=${String(err.message || '')} code=${String(err.code ?? '')}`;
      if (isCancelled && isCancelled()) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=cancelado throw=cancelado ${crus}`);
        throw abortUploadError();
      }
      const msg = extractTelegramErrorText(e);
      if (SESSION_REVOKED_RE.test(msg)) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=session-revoked throw=session-revoked ${crus}`);
        throw e;
      }
      const isFlood = !!(err.seconds || err.code === '420');
      if (isFlood) {
        pool.notifyFlood(err.seconds || 0);
        if (attempt >= 5) {
          this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood throw=teto ${crus}`);
          throw e;
        }
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood decisao=retry ${crus}`);
        continue;
      }
      if (!TRANSIENT_MEDIA_RE.test(msg) || attempt >= 5) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=${TRANSIENT_MEDIA_RE.test(msg) ? 'transiente' : 'outro'} throw=final ${crus}`);
        throw e;
      }
      const waitMs = 1000 * (attempt + 1);
      this.log(`Envio da mídia falhou (tentativa ${attempt + 1}), repetindo em ${Math.round(waitMs / 1000)}s:`, msg || err.message);
      this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=transiente decisao=retry backoff ${waitMs}ms ${crus}`);
      await sleepCancelable(waitMs, isCancelled);
    }
  }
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
): Promise<unknown> {
  try {
    return await this._uploadParts(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused, owner);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err && err.code === 'ECONNABORTED') throw e;
    this.log('Upload paralelo falhou, usando conexão única:', err.message || e);
    return null;
  }
};

export async function uploadViaNativeExecutor(
  storage: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  caption: string,
  targetPeer: unknown,
  owner: BotPoolEntry,
  onProgress?: (p: number, botName?: string) => void,
  stats?: UploadStats,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
): Promise<TgMessage | null> {
  if (process.env.TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR !== '1') return null;
  const checkpointStore = storage._partCheckpointStore;
  if (!checkpointStore?.shouldTrack(size)) return null;

  const plan = await createTelegramUploadPlan({
    localPath,
    size,
    name,
    configuredPartSizeKib: storage.tuning.partSizeKib,
    ownerId: owner.id,
    dcId: Number((owner.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? storage.getDcId() ?? 0) || 0,
    checkpointEnabled: true,
  });
  const lockKey = `${plan.fileIdString}|${plan.ownerId}|${plan.dcId}`;

  return withNativeCheckpointLock(lockKey, async () => {
    let native: ReturnType<typeof loadRustCore>;
    try {
      native = loadRustCore();
    } catch (error) {
      storage.log(`[rust-transfer] executor nativo indisponível antes do envio; usando TypeScript: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }

    const journalDirectory = path.join(checkpointStore.checkpointDir, 'native-executor');
    try {
      await fs.promises.mkdir(journalDirectory, { recursive: true });
    } catch (error) {
      storage.log(`[rust-transfer] não foi possível preparar journal nativo antes do envio; usando TypeScript: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const journalId = crypto.createHash('sha256').update(lockKey, 'utf8').digest('hex');
    const journalPath = path.join(journalDirectory, `${journalId}.journal`);
    const transferId = crypto.randomUUID();
    const protocolContext = {
      schemaVersion: 1,
      protocol: {
        kind: 'telegramUpload',
        context: {
          checkpointTarget: {
            fileId: plan.fileIdString,
            totalParts: plan.partCount,
            partBytes: plan.partSize,
            prefixSha256: plan.prefixSha256,
            ownerId: plan.ownerId,
            dcId: plan.dcId,
          },
          totalBytes: size,
          resumedParts: [],
        },
      },
    };
    let callbackError: unknown;
    let mediaMessage: TgMessage | null = null;
    let executor: NativeTransferExecutor | null = null;

    try {
      try {
        const candidate = new native.NativeTransferExecutor(
          3,
          journalPath,
          500,
          30_000,
          2,
          async (requestJson: string): Promise<string> => {
            try {
              const request = JSON.parse(requestJson) as {
                schemaVersion?: number;
                transfer?: { id?: string };
                protocolContext?: { kind?: string; context?: { resumedParts?: number[]; checkpointTarget?: { fileId?: string; totalParts?: number; partBytes?: number; prefixSha256?: string; ownerId?: string; dcId?: number } } };
              };
              const context = request.protocolContext?.context;
              if (request.schemaVersion !== 1 || request.transfer?.id !== transferId || request.protocolContext?.kind !== 'telegramUpload') {
                throw new Error('Native Telegram transport request has an invalid identity or schema');
              }
              if (
                context?.checkpointTarget?.fileId !== plan.fileIdString ||
                context.checkpointTarget.totalParts !== plan.partCount ||
                context.checkpointTarget.partBytes !== plan.partSize ||
                context.checkpointTarget.prefixSha256 !== plan.prefixSha256 ||
                context.checkpointTarget.ownerId !== plan.ownerId ||
                context.checkpointTarget.dcId !== plan.dcId ||
                !Array.isArray(context.resumedParts)
              ) {
                throw new Error('Native Telegram protocol context does not match the immutable upload plan');
              }

              const handle = await storage._uploadParts(
                localPath,
                size,
                name,
                onProgress,
                stats,
                isCancelled,
                waitIfPaused,
                owner,
                (partIndex) => executor!.reportPartConfirmed(transferId, partIndex),
                {
                  plan,
                  resumedParts: context.resumedParts,
                  checkpointOwner: 'rust',
                },
              );
              if (waitIfPaused) await waitIfPaused();
              if (isCancelled && isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
              mediaMessage = await storage._sendMedia(targetPeer, handle, caption, isCancelled, waitIfPaused, owner);
              return JSON.stringify({ ok: true, confirmedBytes: size });
            } catch (error) {
              callbackError = error;
              const message = error instanceof Error ? error.message : String(error);
              return JSON.stringify({ ok: false, retryable: false, message: (message || 'Telegram upload failed').slice(0, 4096) });
            }
          },
          checkpointStore.checkpointDir,
        );
        if (
          typeof candidate.enqueue !== 'function' ||
          typeof candidate.runNext !== 'function' ||
          typeof candidate.reportPartConfirmed !== 'function' ||
          typeof candidate.close !== 'function'
        ) {
          candidate.close();
          storage.log('[rust-transfer] ABI nativa sem suporte a confirmação durável de partes; usando TypeScript antes do envio.');
          return null;
        }
        executor = candidate;
      } catch (error) {
        storage.log(`[rust-transfer] não foi possível criar executor nativo antes do envio; usando TypeScript: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }

      try {
        await executor.enqueue(transferId, 'upload', size);
      } catch (error) {
        storage.log(`[rust-transfer] enqueue nativo falhou antes do envio; usando TypeScript: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }

      const completedJson = await executor.runNext(JSON.stringify(protocolContext));
      if (!completedJson) throw new Error('Native Telegram executor returned no transfer record');
      const completed = JSON.parse(completedJson) as { id?: string; status?: string; transferredBytes?: number };
      if (completed.id !== transferId || completed.status !== 'completed' || completed.transferredBytes !== size || !mediaMessage) {
        throw callbackError ?? new Error('Native Telegram executor did not confirm the complete media upload');
      }
      return mediaMessage;
    } catch (error) {
      throw callbackError ?? error;
    } finally {
      try {
        executor?.close();
      } catch (error) {
        storage.log(`[rust-transfer] falha ao fechar executor nativo: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
}

TelegramStorage.prototype.uploadFile = async function (
  this: TelegramStorage,
  localPath: string,
  displayName?: string,
  caption?: string,
  onProgress?: (p: number, botName?: string) => void,
  ref?: ChatRef | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>
): Promise<{ msgId: number; size: number }> {
  if (waitIfPaused) await waitIfPaused();
  if (isCancelled && isCancelled()) throw abortUploadError();
  const size = (await fs.promises.stat(localPath)).size;
  const name = displayName || path.basename(localPath);
  const cap = (caption || '').slice(0, 1000);
  const peer = ref ? this._peerFor(ref) : this.peer;
  const stats: UploadStats = {};
  const t0 = Date.now();
  const botPool = this._botPoolFor();
  const owner = await botPool.acquireEntry();

  const uploadViaOwner = async (entry: BotPoolEntry): Promise<TgMessage> => {
    // Resolve o peer do bot ANTES das partes: subir 4000 chunks e só no fim
    // descobrir que a sessão do bot não resolve o canal desperdiça o upload.
    // O resolvePeerForBot devolve o peer primário como fallback legítimo
    // (quem decide é o sendFile do bot) — falha cedo só quando o próprio
    // resolve lança ou devolve nada para um peer presente (mesma rota
    // BOT_ADMIN_ERR_RE que desabilita o bot e retenta via primary).
    const targetPeer = await resolveOwnerPeer(entry, this._botSessionManagerFor(), peer);
    if (!entry.isPrimary && peer && targetPeer == null) {
      throw Object.assign(new Error('CHANNEL_PRIVATE: peer do canal nao resolvido na sessao do bot'), { errorMessage: 'CHANNEL_PRIVATE' });
    }
    const nativeMessage = await uploadViaNativeExecutor(
      this, localPath, size, name, cap, targetPeer, entry, onProgress, stats, isCancelled, waitIfPaused,
    );
    if (nativeMessage) return nativeMessage;
    const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused, entry);
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (!handle) {
      await this._uploadByteBucketFor().consume(size);
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw abortUploadError();
      return (entry.client ?? this.client).sendFile(targetPeer, {
        file: new CustomFile(name, size, localPath), caption: cap, forceDocument: true, workers: entry.pool.laneCount,
        progressCallback: onProgress ? (p: number) => onProgress(Number(p), entry.name) : undefined,
      });
    }
    return this._sendMedia(targetPeer, handle, cap, isCancelled, waitIfPaused, entry);
  };

  const tMedia = Date.now();
  let msg: TgMessage;
  let ownerReleased = false;
  try {
    msg = await uploadViaOwner(owner);
  } catch (err) {
    botPool.releaseEntry(owner);
    ownerReleased = true;
    const errText = extractTelegramErrorText(err);
    if (owner.isPrimary || !BOT_ADMIN_ERR_RE.test(errText)) throw err;
    botPool.disableBot(owner.id, errText);
    const primary = botPool.acquirePrimaryEntry();
    try { msg = await uploadViaOwner(primary); } finally { botPool.releaseEntry(primary); }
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
