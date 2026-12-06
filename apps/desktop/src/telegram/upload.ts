'use strict';
// Chunked upload pipeline: per-lane pacing, retries, parallel workers and media send.
import fs = require('node:fs');
import path = require('node:path');
import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import { TelegramStorage } from './storage';
import { MediaDcConnectionPool } from './media-dc-pool';
import { BotPool } from './bot-pool';
import type { BotLease } from './bot-pool';
import { computePrefixSha256 } from './upload-part-checkpoint';
import type { PartCheckpointTracker } from './upload-part-checkpoint';
import crypto = require('node:crypto');
import type { TgMessage, UploadStats, UploadState, UploadCtx, ChatRef } from './protocol';
import {
  UPLOAD_PART_SIZE,
  LARGE_FILE_THRESHOLD,
  KB,
  TRANSIENT_NET_RE,
  TRANSIENT_MEDIA_RE,
  abortUploadError,
  sleepCancelable,
  partCacheScope,
} from './protocol';
import { normalizePartSizeKib } from '../tuning';

/** Acima disso a parte é considerada lenta (gargalo) e vai para o log. */
const SLOW_PART_MS = 1000;

/** Rótulo curto de uma parte (`12/400`) a partir da requisição de upload. */
function partLabel(req: unknown): string {
  const r = req as { filePart?: unknown; fileTotalParts?: unknown } | null;
  const part = r && typeof r.filePart === 'number' ? String(r.filePart) : '?';
  const total = r && typeof r.fileTotalParts === 'number' ? `/${r.fileTotalParts}` : '';
  return `${part}${total}`;
}

const PREFETCH_BUFFERS = new WeakMap<UploadCtx, Map<number, Promise<Buffer>>>();
const PART_RESUME_STATE = new WeakMap<UploadCtx, { completed: Set<number>; tracker: PartCheckpointTracker | null }>();

function deriveDeterministicFileId(prefixSha256: string, name: string, size: number, partSize: number): UploadCtx['fileId'] {
  const digest = crypto.createHash('sha256').update(`${prefixSha256}|${name}|${size}|${partSize}`, 'utf8').digest().subarray(0, 8);
  digest[7] = digest[7] & 0x7f;
  return readBigIntFromBuffer(digest, true, true);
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
    _mediaPoolFor(): MediaDcConnectionPool;
    _botPoolFor(): BotPool;
    _readFileSlice(fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer>;
    _sendPartWithRetry(partReq: unknown, state: UploadState, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<void>;
    _runUploadWorker(ctx: UploadCtx): Promise<void>;
    _uploadParts(localPath: string, size: number, name: string, onProgress?: (p: number) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<unknown>;
    _sendMedia(peer: unknown, handle: unknown, caption: string, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<TgMessage>;
    _tryParallelUpload(localPath: string, size: number, name: string, onProgress?: (p: number) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<unknown>;
    uploadFile(localPath: string, displayName?: string, caption?: string, onProgress?: (p: number) => void, ref?: ChatRef | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>): Promise<{ msgId: number; size: number }>;
  }
}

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
    log: this.log,
  });
  return this._mediaPool;
};

/** Lazily builds the multi-bot rotation pool backed by the primary upload pool. */
TelegramStorage.prototype._botPoolFor = function (this: TelegramStorage): BotPool {
  if (this._botPool) return this._botPool;
  const primaryPool = this._mediaPoolFor();
  this._botPool = new BotPool({
    primaryPool,
    tokens: this._botTokens,
    createBotPool: (_token, _index) => primaryPool.createSibling(this.client),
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
  waitIfPaused?: () => Promise<void>
): Promise<void> {
  const botPool = this._botPoolFor();
  let retries = 0;
  for (;;) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    let lease: BotLease | undefined;
    try {
      lease = await botPool.acquire();
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw abortUploadError();
      const sender = await botPool.senderFor(lease);
      const tSend = Date.now();
      await sender.send(partReq);
      const sendMs = Date.now() - tSend;
      botPool.reportSuccess(lease.bot.id);
      if (sendMs >= SLOW_PART_MS) this.log(`Parte ${partLabel(partReq)} lenta: ${sendMs}ms (${lease.bot.id} lane ${lease.lane.index})`);
      return;
    } catch (e) {
      const err = e as { code?: string; seconds?: number; errorMessage?: string };
      if (err && err.code === 'ECONNABORTED') throw e;
      if (isCancelled && isCancelled()) throw abortUploadError();
      if (err.seconds || err.code === '420') {
        state.floods++;
        state.floodMs += Math.max(1, err.seconds || 5) * 1000;
        const botId = lease ? lease.bot.id : 'primary';
        const laneIdx = lease ? lease.lane.index : '?';
        this.log(`FLOOD na parte ${partLabel(partReq)} (${botId} lane ${laneIdx}): retry_after=${Math.max(1, err.seconds || 5)}s`);
        botPool.reportFlood(botId, err.seconds || 0);
        continue;
      }
      const connected = lease ? lease.bot.pool.isConnected() : true;
      const transient = !connected || TRANSIENT_NET_RE.test(err.errorMessage || '');
      if (transient && ++retries < 8) {
        state.retries++;
        await sleepCancelable(500, isCancelled);
        continue;
      }
      throw e;
    } finally {
      if (lease) botPool.release(lease);
    }
  }
};

function startSliceRead(
  storage: TelegramStorage,
  ctx: UploadCtx,
  partIdx: number,
): Promise<Buffer> {
  const begin = partIdx * ctx.partSize;
  const len = Math.min(ctx.partSize, ctx.size - begin);
  return storage._readFileSlice(ctx.fh, ctx.localPath, begin, len);
}

function prefetchNextSlice(
  storage: TelegramStorage,
  ctx: UploadCtx,
  prefetched: Map<number, Promise<Buffer>>,
  partIdx: number,
): void {
  if (partIdx >= ctx.partCount || prefetched.has(partIdx) || ctx.state.error) return;
  const promise = startSliceRead(storage, ctx, partIdx);
  promise.catch(() => {});
  prefetched.set(partIdx, promise);
}

function takeSlice(
  storage: TelegramStorage,
  ctx: UploadCtx,
  prefetched: Map<number, Promise<Buffer>>,
  partIdx: number,
): Promise<Buffer> {
  const existing = prefetched.get(partIdx);
  if (existing) {
    prefetched.delete(partIdx);
    return existing;
  }
  return startSliceRead(storage, ctx, partIdx);
}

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
      await this._sendPartWithRetry(req, ctx.state, ctx.isCancelled, ctx.waitIfPaused);
      if (resumeState && resumeState.tracker) await resumeState.tracker.markCompleted(partIdx);
      ctx.state.uploaded += bytes.length;
      if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size));
    } catch (e) {
      ctx.state.error = e;
    }
  }
};

TelegramStorage.prototype._uploadParts = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>
): Promise<unknown> {
  const t0 = Date.now();
  const botPool = this._botPoolFor();
  const isLarge = size > LARGE_FILE_THRESHOLD;
  const partSize = Math.min(UPLOAD_PART_SIZE, normalizePartSizeKib(this.tuning.partSizeKib) * KB);
  const partCount = Math.max(1, Math.ceil(size / partSize));
  const workerCount = Math.min(partCount, botPool.laneCount);
  this.log(`Upload iniciado: ${name} (${(size / KB).toFixed(0)} KiB, ${partCount} parte(s) de ${(partSize / KB).toFixed(0)} KiB, ${workerCount} worker(s))`);

  const cpStore = this._partCheckpointStore;
  const trackParts = Boolean(cpStore && cpStore.shouldTrack(size));
  const prefixSha256 = trackParts ? await computePrefixSha256(localPath) : '';
  const fileId = trackParts
    ? deriveDeterministicFileId(prefixSha256, name, size, partSize)
    : readBigIntFromBuffer(generateRandomBytes(8), true, true);
  const completed = trackParts
    ? await cpStore!.prepareResume({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, prefixSha256 })
    : new Set<number>();
  const tracker = trackParts
    ? cpStore!.createTracker({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, prefixSha256, completedParts: completed })
    : null;

  const fh = await fs.promises.open(localPath, 'r');
  const state: UploadState = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0 };
  const ctx: UploadCtx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress, isCancelled, waitIfPaused };
  if (tracker) PART_RESUME_STATE.set(ctx, { completed, tracker });
  try {
    await Promise.allSettled(Array.from({ length: workerCount }, () => this._runUploadWorker(ctx)));
  } finally {
    PREFETCH_BUFFERS.delete(ctx);
    PART_RESUME_STATE.delete(ctx);
    await fh.close().catch(() => {});
  }
  if (state.error) {
    if (tracker) await tracker.flush().catch(() => {});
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
  waitIfPaused?: () => Promise<void>
): Promise<TgMessage> {
  const pool = this._mediaPoolFor();
  for (let attempt = 0; ; attempt++) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled && isCancelled()) throw abortUploadError();
    try {
      // `messages.sendMedia` passa pelo MESMO gate global do upload das partes.
      const msg = await pool.run(() => this.client.sendFile(peer, { file: handle, caption, forceDocument: true }));
      pool.notifySuccess();
      return msg;
    } catch (e) {
      const err = e as { errorMessage?: string; seconds?: number; code?: string; message?: string };
      if (isCancelled && isCancelled()) throw abortUploadError();
      const msg = err.errorMessage || '';
      const isFlood = !!(err.seconds || err.code === '420');
      if (isFlood) {
        pool.notifyFlood(err.seconds || 0);
        if (attempt >= 5) throw e;
        continue;
      }
      if (!TRANSIENT_MEDIA_RE.test(msg) || attempt >= 5) throw e;
      const waitMs = 1000 * (attempt + 1);
      this.log(`Envio da mídia falhou (tentativa ${attempt + 1}), repetindo em ${Math.round(waitMs / 1000)}s:`, msg || err.message);
      await sleepCancelable(waitMs, isCancelled);
    }
  }
};

TelegramStorage.prototype._tryParallelUpload = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>
): Promise<unknown> {
  try {
    return await this._uploadParts(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err && err.code === 'ECONNABORTED') throw e;
    this.log('Upload paralelo falhou, usando conexão única:', err.message || e);
    return null;
  }
};

TelegramStorage.prototype.uploadFile = async function (
  this: TelegramStorage,
  localPath: string,
  displayName?: string,
  caption?: string,
  onProgress?: (p: number) => void,
  ref?: ChatRef | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>
): Promise<{ msgId: number; size: number }> {
  if (waitIfPaused) await waitIfPaused();
  if (isCancelled && isCancelled()) throw abortUploadError();
  const size = fs.statSync(localPath).size;
  const name = displayName || path.basename(localPath);
  const cap = (caption || '').slice(0, 1000);
  const peer = ref ? this._peerFor(ref) : this.peer;
  const stats: UploadStats = {};
  const t0 = Date.now();
  const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused);
  if (waitIfPaused) await waitIfPaused();
  if (isCancelled && isCancelled()) throw abortUploadError();
  const tMedia = Date.now();
  const msg = handle
    ? await this._sendMedia(peer, handle, cap, isCancelled, waitIfPaused)
    : await this.client.sendFile(peer, {
        file: new CustomFile(name, size, localPath),
        caption: cap,
        forceDocument: true,
        workers: this.tuning.uploadLanes,
        progressCallback: onProgress ? (p: number) => onProgress(Number(p)) : undefined,
      });
  const mediaMs = Date.now() - tMedia;
  const totalMs = Date.now() - t0;
  const mb = size / 1048576;
  const rate = totalMs > 0 ? mb / (totalMs / 1000) : 0;
  this.log(`Upload ${name}: ${mb.toFixed(1)} MB em ${(totalMs / 1000).toFixed(1)}s (${rate.toFixed(2)} MB/s) — partes ${stats.partCount || '?'}x${(stats.partSize || 0) / KB}KiB em ${((stats.partesMs || 0) / 1000).toFixed(1)}s, mídia ${(mediaMs / 1000).toFixed(1)}s, flood ${stats.floods || 0}x${((stats.floodMs || 0) / 1000).toFixed(1)}s, reenvios ${stats.reenvios || 0}`);
  this._msgCache.set(`${partCacheScope(ref)}:${msg.id}`, { msg, at: Date.now() });
  return { msgId: msg.id, size };
};