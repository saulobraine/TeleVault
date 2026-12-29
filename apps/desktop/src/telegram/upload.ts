'use strict';
// Chunked upload pipeline: per-lane pacing, retries, parallel workers and media send.
import fs = require('node:fs');
import path = require('node:path');
import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import { TelegramStorage } from './storage';
import { MediaDcConnectionPool } from './media-dc-pool';
import { ByteTokenBucket } from '../byte-token-bucket';
import { BotPool } from './bot-pool';
import type { BotLease, BotPoolEntry } from './bot-pool';
import { BotSessionManager, BOT_ADMIN_ERR_RE } from './bot-sessions';
import { computeFileHandleSha256 } from './upload-part-checkpoint';
import type { PartCheckpointTracker } from './upload-part-checkpoint';
import type { TgMessage, UploadStats, UploadState, UploadCtx, ChatRef } from './protocol';
import {
  UPLOAD_PART_SIZE,
  UPLOAD_MAX_PARTS,
  LARGE_FILE_THRESHOLD,
  KB,
  TRANSIENT_NET_RE,
  TRANSIENT_MEDIA_RE,
  SESSION_REVOKED_RE,
  abortUploadError,
  sleepCancelable,
  partCacheScope,
} from './protocol';
import {
  SLOW_PART_MS, PART_SEND_TIMEOUT_MS, partLabel, deriveDeterministicFileId,
  sendPartWithTimeout, acquireOwnerLane, releaseOwnerLane, resolveOwnerPeer,
  extractTelegramErrorText, prefetchNextSlice, takeSlice,
} from './upload-helpers';
import { normalizePartSizeKib, VALID_PART_SIZES_KIB } from '../tuning';

const PREFETCH_BUFFERS = new WeakMap<UploadCtx, Map<number, Promise<Buffer>>>();
const PART_RESUME_STATE = new WeakMap<UploadCtx, { completed: Set<number>; tracker: PartCheckpointTracker | null }>();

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
    _uploadParts(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<unknown>;
    _sendMedia(peer: unknown, handle: unknown, caption: string, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, onProgress?: (p: number, botName?: string) => void, randomId?: string, onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>): Promise<TgMessage>;
    _tryParallelUpload(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<unknown>;
    uploadFile(localPath: string, displayName?: string, caption?: string, onProgress?: (p: number, botName?: string) => void, ref?: ChatRef | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, randomId?: string, preferredOwnerId?: string, onOwnerSelected?: (ownerId: string) => Promise<void>, onPublicationState?: (status: 'sending' | 'unknown' | 'confirmed', msgId?: number) => Promise<void>): Promise<{ msgId: number; size: number }>;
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
    if (state.error) throw state.error;
    if (waitIfPaused) await waitIfPaused();
    if (state.error) throw state.error;
    if (isCancelled && isCancelled()) throw abortUploadError();
    let lease: BotLease | undefined;
    try {
      const partBytes = (partReq as { bytes?: { length?: number } } | null)?.bytes?.length;
      lease = await acquireOwnerLane(botPool, owner, partBytes);
      if (state.error) throw state.error;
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
      // A timeout only ends our wait; it cannot cancel an MTProto request already
      // written to the socket. Its remote outcome is ambiguous, so retrying the
      // same part can overlap the still-pending request and duplicate side effects.
      // Fail this upload attempt and let the normal resume path reconcile it.
      if (err.isPartTimeout) {
        // Publish the fatal state before releasing the lane in finally. Workers
        // already queued for a lane must observe it and avoid starting new RPCs.
        state.error = e;
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=timeout-part-send decisao=fail-ambiguous ${crus}`);
        logResumo();
        throw e;
      }
      if (err.seconds || err.code === '420') {
        const waitMs = computeFloodWaitMs(err.seconds);
        const retryAfterSec = Math.ceil(waitMs / 1000);
        state.floods++;
        state.floodMs += waitMs;
        const botId = lease ? lease.bot.id : 'primary';
        const botName = lease ? lease.bot.name : 'Principal';
        const laneIdx = lease ? lease.lane.index : '?';
        this.log(`FLOOD na parte ${label} (${botName} [${botId}] lane ${laneIdx}): retry_after=${retryAfterSec}s`);
        botPool.reportFlood(botId, err.seconds || 0);
        if (state.floods >= 8) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${retryAfterSec}s throw=teto-floods ${crus}`);
          logResumo();
          throw e;
        }
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${retryAfterSec}s decisao=retry backoff ${waitMs}ms ${crus}`);
        await sleepCancelable(waitMs, isCancelled);
        continue;
      }
      const connected = lease ? lease.bot.pool.isConnected() : true;
      const isTimeout = Boolean(err.isPartTimeout);
      const transient = isTimeout || !connected || isTransientPartError(extractTelegramErrorText(e));
      const classe = isTimeout ? 'timeout-part-send' : transient ? 'transiente' : 'outro';
      if (transient && ++retries < 8) {
        if (isTimeout) {
          const botLabel = lease ? `${lease.bot.name} (${lease.bot.id})` : 'Principal';
          this.log(`Timeout na parte ${label} em ${botLabel}, retentando (${retries}/8)...`);
        }
        const waitMs = computePartRetryBackoffMs(retries);
        state.retries++;
        this.log(`[upload] parte=${label} tentativa ${retries}/8 classe=${classe} decisao=retry backoff ${waitMs}ms ${crus}`);
        await sleepCancelable(waitMs, isCancelled);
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
    fileId = trackParts
      ? deriveDeterministicFileId(contentSha256, name, size, partSize, ownerId, dcId)
      : readBigIntFromBuffer(generateRandomBytes(8), true, true);
    completed = trackParts
      ? await cpStore!.prepareResume({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId })
      : new Set<number>();
    tracker = trackParts
      ? cpStore!.createTracker({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId, completedParts: completed })
      : null;

    state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, lastBotName: owner?.name };
    ctx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress, isCancelled, waitIfPaused, owner };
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
    if (tracker) await tracker.finish();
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
): Promise<TgMessage> {
  const pool = owner ? owner.pool : this._mediaPoolFor();
  const client = owner?.client ?? this.client;
  for (let attempt = 0; ; attempt++) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    try {
      const mediaBytes = typeof (handle as { size?: unknown })?.size === 'number' ? (handle as { size: number }).size : 0;
      const msg = await pool.run(() => {
        if (isCancelled && isCancelled()) throw abortUploadError();
        return client.sendFile(peer, { file: handle, caption, forceDocument: true, workers: pool.laneCount, progressCallback: onProgress ? (p: number) => onProgress(Number(p), owner?.name) : undefined, ...(randomId ? { randomId } : {}), ...(onPublicationState ? { onPublicationState } : {}) });
      }, mediaBytes);
      pool.notifySuccess();
      if (attempt > 0) this.log(`[upload:media] concluida apos ${attempt + 1} tentativas`);
      return msg;
    } catch (e) {
      const err = e as { errorMessage?: string; seconds?: number; code?: string; message?: string };
      const crus = `errorMessage=${String(err.errorMessage || '')} message=${String(err.message || '')} code=${String(err.code ?? '')}`;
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
      if (/TIMEOUT|ECONNRESET|closed|disconnect|socket hang up/i.test(msg)) {
        // SendMedia may have committed the message before its response was lost.
        // Retrying with a fresh randomId can create a duplicate visible message.
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=resultado-ambiguo decisao=fail-sem-retry ${crus}`);
        throw e;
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
  const owner = await botPool.acquireEntry(preferredOwnerId);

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
    const targetPeer = await resolveOwnerPeer(entry, this._botSessionManagerFor(), peer);
    if (!entry.isPrimary && peer && targetPeer == null) {
      throw Object.assign(new Error('CHANNEL_PRIVATE: peer do canal nao resolvido na sessao do bot'), { errorMessage: 'CHANNEL_PRIVATE' });
    }
    const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused, entry);
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (!handle) {
      const fallbackFile = new CustomFile(name, size, localPath);
      return this._sendMedia(targetPeer, fallbackFile, cap, isCancelled, waitIfPaused, entry, onProgress, randomId, onPublicationState);
    }
    return this._sendMedia(targetPeer, handle, cap, isCancelled, waitIfPaused, entry, onProgress, randomId, onPublicationState);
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