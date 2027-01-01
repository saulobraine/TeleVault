'use strict';
// Read path: message cache, file locations, chunk retries and decrypted range streaming.
import crypto = require('node:crypto');
import { Api } from 'telegram';
import bigInt = require('big-integer');
import * as cryptoMod from '../crypto';
import type { BlockDescriptor } from '../crypto';
import type { IndexPart, ChatRef } from '../index-store';
import { TelegramStorage } from './storage';
import type { TgMessage, ChunkState, CryptoContext } from './protocol';
import type { IsCancelledFn } from '../webdav/types';
import { CHUNK_SIZE, abortUploadError, sleepCancelable, partCacheScope, SESSION_REVOKED_RE, TRANSIENT_NET_RE } from './protocol';
import { ChunkRateLimiter } from '../chunk-rate-limiter';
import { ByteTokenBucket } from '../byte-token-bucket';
import { DEFAULT_TUNING } from '../tuning';
import { findPeIconRegion, selectLargestPhoto } from './media-info';
import { getFloodWaitSeconds, isPermanentBotAuthError } from './bot-errors';
import {
  type ReadAheadEntry,
  READ_AHEAD_TTL_MS,
  decryptBlockWithRetry,
  getReadAheadCache,
  readAheadKey,
  scheduleReadAhead,
  isSequentialStart,
  updateSequentialCursor,
} from './reader-helpers';

interface CdnRedirectShape {
  dcId: number;
  fileToken: Uint8Array;
  encryptionKey: Uint8Array;
  encryptionIv: Uint8Array;
}

const botMessageCaches = new WeakMap<TelegramStorage, Map<string, { msg: TgMessage; at: number }>>();
const pendingMessageRefreshes = new WeakMap<TelegramStorage, Map<string, Promise<TgMessage>>>();
const MAX_REFERENCE_REFRESHES = 2;

function validateChunkBytes(bytes: Buffer, part: IndexPart, offset: number): Buffer {
  const total = Number(part.encSize || part.size || 0);
  if (bytes.length > CHUNK_SIZE || (total > offset && bytes.length !== Math.min(CHUNK_SIZE, total - offset))) {
    throw Object.assign(
      new Error('Telegram retornou intervalo incompleto: ' + bytes.length + ' bytes no offset ' + offset),
      { code: 'ETRUNCATED' },
    );
  }
  return bytes;
}
function isFileReferenceError(error: unknown): boolean {
  const value = error as { errorMessage?: string; message?: string };
  return /FILE_REFERENCE_(?:EXPIRED|INVALID|EMPTY)|FILE_REFERENCE/i.test(String(value?.errorMessage || value?.message || error));
}

declare module './storage' {
  interface TelegramStorage {
    _waitForConnectivity?: (isCancelled?: IsCancelledFn) => Promise<void>;
    _downloadLimiter?: ChunkRateLimiter;
    _readAheadCache?: Map<string, ReadAheadEntry>;
    _chunkInFlight?: Map<string, Promise<Buffer>>;
    _readSeqCursor?: Map<string, number>;
    _downloadLimiterFor(): ChunkRateLimiter;
    _getMessage(part: IndexPart, fresh: boolean): Promise<TgMessage>;
    getCachedThumbnail(part: IndexPart, signal?: AbortSignal): Promise<{ data: Buffer; mime: string } | null>;
    _fileLocation(msg: TgMessage, part: IndexPart): { dcId?: number; loc: Api.InputDocumentFileLocation | Api.InputPhotoFileLocation };
    _handleChunkError(err: unknown, attempt: number, state: ChunkState, isCancelled?: IsCancelledFn): Promise<void>;
    _getChunk(part: IndexPart, offset: number, state: ChunkState, isCancelled?: IsCancelledFn): Promise<Buffer>;
    _previewKey(part: IndexPart, isEncrypted?: boolean): string;
    _isCacheableChunk(part: IndexPart, offset: number, isEncrypted?: boolean): boolean;
    _recordPeRegion(part: IndexPart, buf0: Buffer): number[];
    _trecho(part: IndexPart, offset: number, state: ChunkState, isEncrypted?: boolean, isCancelled?: IsCancelledFn): Promise<Buffer>;
    readRange(part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null, isCancelled?: IsCancelledFn): AsyncGenerator<Buffer>;
  }
}

async function* readEncryptedRange(
  storage: TelegramStorage,
  part: IndexPart,
  start: number,
  end: number,
  cryptoCtx: CryptoContext,
  isCancelled?: IsCancelledFn,
): AsyncGenerator<Buffer> {
  const totalPlain = typeof part.size === 'number' ? part.size : 0;
  const mapped = cryptoMod.mapPlainRange(start, end, totalPlain);
  if (!mapped.blocks.length) return;
  const sequential = isSequentialStart(storage, part, start, true);
  const state: ChunkState = {};
  const pending: Array<{ blk: BlockDescriptor; promise: Promise<Buffer> }> = [];
  let next = 0;
  let parallelism = 1;
  let readCount = 0;
  const launch = (): void => {
    while (pending.length < parallelism && next < mapped.blocks.length) {
      const blk = mapped.blocks[next++];
      pending.push({ blk, promise: storage._trecho(part, blk.encOffset, state, true, isCancelled) });
    }
  };
  launch();
  while (pending.length) {
    const { blk, promise } = pending.shift()!;
    const encBuf = await promise;
    if (++readCount >= 2) parallelism = (storage.tuning ?? DEFAULT_TUNING).readParallelism;
    launch();
    if (sequential || readCount >= 2) {
      const lastBlk = mapped.blocks[mapped.blocks.length - 1];
      scheduleReadAhead(storage, part, lastBlk.encOffset, true);
    }
    const plainBuf = await decryptBlockWithRetry(storage, part, blk, encBuf, state, cryptoCtx);
    if (blk.sliceStart < blk.sliceEnd) yield plainBuf.subarray(blk.sliceStart, blk.sliceEnd);
  }
  updateSequentialCursor(storage, part, end, true);
}

async function* readPlainRange(
  storage: TelegramStorage,
  part: IndexPart,
  start: number,
  end: number,
  isCancelled?: IsCancelledFn,
): AsyncGenerator<Buffer> {
  const first = Math.floor(start / CHUNK_SIZE) * CHUNK_SIZE;
  const offsets: number[] = [];
  for (let o = first; o <= end; o += CHUNK_SIZE) offsets.push(o);
  const sequential = isSequentialStart(storage, part, start, false);
  const state: ChunkState = {};
  const pending: Array<{ o: number; promise: Promise<Buffer> }> = [];
  let next = 0;
  let parallelism = 1;
  let readCount = 0;
  const launch = (): void => {
    while (pending.length < parallelism && next < offsets.length) {
      const o = offsets[next++];
      pending.push({ o, promise: storage._trecho(part, o, state, false, isCancelled) });
    }
  };
  launch();
  while (pending.length) {
    const { o, promise } = pending.shift()!;
    const buf = await promise;
    if (++readCount >= 2) parallelism = (storage.tuning ?? DEFAULT_TUNING).readParallelism;
    launch();
    if (sequential || readCount >= 2) {
      scheduleReadAhead(storage, part, offsets[offsets.length - 1], false);
    }
    const s = Math.max(start - o, 0);
    const e = Math.min(end - o + 1, buf.length);
    if (s < e) yield buf.subarray(s, e);
    if (buf.length < CHUNK_SIZE) break;
  }
  updateSequentialCursor(storage, part, end, false);
}

TelegramStorage.prototype._getMessage = async function (this: TelegramStorage, part: IndexPart, fresh: boolean): Promise<TgMessage> {
  const ref = part.chat;
  const msgId = part.msgId;
  const cacheKey = partCacheScope(ref) + ':' + msgId;
  const cached = this._msgCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.at < (this.tuning ?? DEFAULT_TUNING).msgCacheTtlMs) return cached.msg;

  if (fresh) this._msgCache.delete(cacheKey);
  let pending = pendingMessageRefreshes.get(this);
  if (!pending) { pending = new Map(); pendingMessageRefreshes.set(this, pending); }
  const pendingKey = fresh ? cacheKey + ':fresh' : cacheKey;
  const inFlight = pending.get(pendingKey);
  if (inFlight) return inFlight;
  const refresh = (async (): Promise<TgMessage> => {
    const [msg] = await this.client.getMessages(this._peerFor(ref), { ids: [msgId] });
    if (!msg || msg.id !== msgId || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error('Mensagem ' + msgId + ' não encontrada ou sem mídia no Telegram'), { code: 'ENOENT' });
    }
    this._msgCache.set(cacheKey, { msg, at: Date.now() });
    return msg;
  })();
  pending.set(pendingKey, refresh);
  try { return await refresh; }
  finally { if (pending.get(pendingKey) === refresh) pending.delete(pendingKey); }
};
const MAX_CACHED_THUMBNAIL_BYTES = 256 * 1024;
const thumbnailBytesCache = new Map<string, { data: Buffer; mime: string; at: number }>();
const THUMBNAIL_CACHE_TTL_MS = 30 * 60 * 1000;
const pendingThumbnailMetadata = new WeakMap<TelegramStorage, Map<string, Promise<TgMessage>>>();

function abortableThumbnail<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { signal.removeEventListener('abort', onAbort); resolve(null); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => { signal.removeEventListener('abort', onAbort); resolve(value); }, (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

function sniffThumbnailMime(data: Buffer): string | null {
  if (data.length < 12 || data.length > MAX_CACHED_THUMBNAIL_BYTES) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.toString('ascii', 0, 6) === 'GIF87a' || data.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  return null;
}

TelegramStorage.prototype.getCachedThumbnail = async function (
  this: TelegramStorage,
  part: IndexPart,
  signal?: AbortSignal,
): Promise<{ data: Buffer; mime: string } | null> {
  if (signal?.aborted || !part.chat || !Number.isInteger(part.msgId)) return null;
  const key = `${partCacheScope(part.chat)}:${part.msgId}`;
  const cached = thumbnailBytesCache.get(key);
  if (cached && Date.now() - cached.at < THUMBNAIL_CACHE_TTL_MS) {
    cached.at = Date.now();
    return { data: Buffer.from(cached.data), mime: cached.mime };
  }
  try {
    // getMessages fetches only Telegram metadata; we intentionally accept only
    // PhotoCachedSize bytes already embedded in that metadata, never GetFile or
    // downloadMedia (which could fetch original content). GramJS getMessages has
    // no AbortSignal support: cancellation stops this waiter, while the shared
    // metadata request is allowed to finish and populate the existing message cache.
    let pendingByKey = pendingThumbnailMetadata.get(this);
    if (!pendingByKey) {
      pendingByKey = new Map();
      pendingThumbnailMetadata.set(this, pendingByKey);
    }
    let messagePromise = pendingByKey.get(key);
    if (!messagePromise) {
      messagePromise = this._getMessage(part, false);
      pendingByKey.set(key, messagePromise);
      const clear = (): void => { if (pendingByKey!.get(key) === messagePromise) pendingByKey!.delete(key); };
      void messagePromise.then(clear, clear);
    }
    const message = await abortableThumbnail(messagePromise, signal);
    if (!message || signal?.aborted) return null;
    const media = message.media;
    const sizes = media?.photo?.sizes ?? media?.document?.thumbs ?? [];
    const cachedSizes = sizes
      .filter((size) => size instanceof Api.PhotoCachedSize && Buffer.isBuffer(size.bytes) && size.bytes.length <= MAX_CACHED_THUMBNAIL_BYTES)
      .sort((a, b) => (b.bytes?.length || 0) - (a.bytes?.length || 0));
    for (const size of cachedSizes) {
      const data = Buffer.from(size.bytes!);
      const mime = sniffThumbnailMime(data);
      if (!mime) continue;
      thumbnailBytesCache.set(key, { data, mime, at: Date.now() });
      while (thumbnailBytesCache.size > 128) thumbnailBytesCache.delete(thumbnailBytesCache.keys().next().value!);
      return { data: Buffer.from(data), mime };
    }
  } catch {
    return null;
  }
  return null;
};

TelegramStorage.prototype._fileLocation = function (this: TelegramStorage, msg: TgMessage, part: IndexPart): { dcId?: number; loc: Api.InputDocumentFileLocation | Api.InputPhotoFileLocation } {
  const media = msg.media!;
  if (media.document) {
    const doc = media.document;
    return {
      dcId: doc.dcId,
      loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }),
    };
  }
  const photo = media.photo!;
  const thumb = (typeof part === 'object' && part.thumb) || selectLargestPhoto(photo).type;
  return {
    dcId: photo.dcId,
    loc: new Api.InputPhotoFileLocation({ id: photo.id, accessHash: photo.accessHash, fileReference: photo.fileReference, thumbSize: thumb }),
  };
};

TelegramStorage.prototype._handleChunkError = async function (this: TelegramStorage, err: unknown, attempt: number, state: ChunkState, isCancelled?: IsCancelledFn): Promise<void> {
  if (isCancelled?.()) throw abortUploadError();

  const e = err as { errorMessage?: string; code?: string; newDc?: number; seconds?: number; message?: string };
  const msg = e.errorMessage || e.message || '';
  if (e.code === 'ENOENT' || e.code === 'ECONNABORTED') throw err;
  if (isFileReferenceError(err)) {
    const refreshes = Number(state.refRefreshAttempts || 0) + 1;
    state.refRefreshAttempts = refreshes;
    state.refRefresh = true;
    if (refreshes > MAX_REFERENCE_REFRESHES) {
      throw Object.assign(new Error('Telegram rejeitou a referência após ' + MAX_REFERENCE_REFRESHES + ' renovações'), { code: 'FILE_REFERENCE_REFRESH_EXHAUSTED', cause: err });
    }
    return;
  }
  const migratedDc = Number(e.newDc || msg.match(/FILE_MIGRATE_(\d+)/)?.[1] || 0);
  if (migratedDc > 0) { state.dcId = migratedDc; return; }
  const floodSeconds = Number(e.seconds || msg.match(/FLOOD_WAIT_(\d+)/)?.[1] || 0);
  if (floodSeconds > 0) { await sleepCancelable(floodSeconds * 1000, isCancelled); return; }
  const networkError = /ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|EPIPE|ETRUNCATED/i.test(String(e.code || ''))
    || /socket hang up|timed out|timeout|network is unreachable|connection reset/i.test(String(e.message || msg));
  if (networkError && attempt < 6) {
    await sleepCancelable(Math.min(500 * (attempt + 1), 3000), isCancelled);
    if (isCancelled?.()) throw abortUploadError();
    await this._waitForConnectivity?.(isCancelled);
    return;
  }
  if (attempt < 4) { await sleepCancelable(500 * (attempt + 1), isCancelled); return; }
  throw err;
};
function isCdnRedirect(res: unknown): res is CdnRedirectShape {
  if (res instanceof Api.upload.FileCdnRedirect) return true;
  if (!res || typeof res !== 'object') return false;
  const r = res as Record<string, unknown>;
  return typeof r.dcId === 'number' && !!r.fileToken && !!r.encryptionKey && !!r.encryptionIv;
}

function incrementCtrIv(baseIv: Buffer, blockOffset: number): Buffer {
  const iv = Buffer.from(baseIv);
  let carry = blockOffset;
  for (let i = iv.length - 1; i >= 0 && carry > 0; i--) {
    const sum = iv[i] + (carry & 0xff);
    iv[i] = sum & 0xff;
    carry = Math.floor(carry / 256) + (sum >> 8);
  }
  return iv;
}

function decryptCdnSlice(cipherBytes: Buffer, key: Buffer, iv: Buffer, offset: number): Buffer {
  const algo = key.length === 32 ? 'aes-256-ctr' : (key.length === 24 ? 'aes-192-ctr' : 'aes-128-ctr');
  const adjustedIv = incrementCtrIv(iv, Math.floor(offset / 16));
  const decipher = crypto.createDecipheriv(algo, key, adjustedIv);
  return Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
}

async function fetchCdnChunk(
  client: Pick<TelegramStorage['client'], 'getSender' | 'invokeWithSender'>,
  redirect: CdnRedirectShape,
  offset: number,
): Promise<Buffer> {
  const cdnSender = await client.getSender(redirect.dcId);
  const cdnRes = await client.invokeWithSender(new Api.upload.GetCdnFile({
    fileToken: Buffer.from(redirect.fileToken),
    offset: bigInt(offset),
    limit: CHUNK_SIZE,
  }), cdnSender) as { bytes?: Uint8Array };
  if (!cdnRes || !cdnRes.bytes) throw new Error('CDN_REUPLOAD_NEEDED');
  return decryptCdnSlice(
    Buffer.from(cdnRes.bytes),
    Buffer.from(redirect.encryptionKey),
    Buffer.from(redirect.encryptionIv),
    offset,
  );
}

TelegramStorage.prototype._downloadLimiterFor = function (this: TelegramStorage): ChunkRateLimiter {
  if (this._downloadLimiter) return this._downloadLimiter;
  const parallelism = Math.max(1, (this.tuning ?? DEFAULT_TUNING).readParallelism);
  const downloadLimitKibPerSec = Number((this.tuning as Record<string, unknown> | undefined)?.downloadLimitKibPerSec ?? 0);
  this._downloadLimiter = new ChunkRateLimiter({
    maxConcurrency: parallelism,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 2000,
    floodIntervalMs: 400,
    floodMarginMs: 1000,
    cooldownMs: 3000,
    byteBucket: new ByteTokenBucket({ limitKibPerSec: downloadLimitKibPerSec }),
    defaultChunkBytes: CHUNK_SIZE,
  });
  return this._downloadLimiter;
};

TelegramStorage.prototype._getChunk = async function (this: TelegramStorage, part: IndexPart, offset: number, state: ChunkState, isCancelled?: IsCancelledFn): Promise<Buffer> {
  const chunkState: ChunkState = { ...state, refRefresh: false, refRefreshAttempts: 0 };
  const correlationId = crypto.randomUUID();
  const limiter = this._downloadLimiterFor();
  const botPool = this._botPoolFor();
  let cdnSupported = true;
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (isCancelled?.()) throw abortUploadError();
    await this._waitForConnectivity?.(isCancelled);
    let entry: import('./bot-pool').BotPoolEntry | undefined;
    this.log(JSON.stringify({ event: 'telegram.chunk.attempt', correlationId, msgId: part.msgId, offset, attempt: attempt + 1, refresh: chunkState.refRefresh === true }));
    try {
      // Reserve the global read slot before a bot lease. This bounds the whole
      // operation (metadata + GetFile + CDN), not only the final RPC, and keeps
      // large multi-file queues from hoarding bot leases while waiting on I/O.
      const buf = await limiter.run(async () => {
        entry = await botPool.acquireEntry(undefined, isCancelled, Number(this.tuning?.downloadChunksPerBot) || 2);
        try {
          const client = (entry.isPrimary ? this.client : entry.client ?? this.client) as TelegramStorage['client'];
          let msg: TgMessage;
          if (entry.isPrimary || part.chat?.type !== 'channel') {
            const fresh = attempt > 0 && !!chunkState.refRefresh;
            msg = await this._getMessage(part, fresh);
            if (fresh) chunkState.refRefresh = false;
          } else {
            const manager = this._botSessionManagerFor();
            const session = await manager.getOrCreateSession({
              id: entry.id,
              name: entry.name,
              token: entry.token!,
            }, isCancelled);
            const cacheKey = `${entry.token}:${partCacheScope(part.chat)}:${part.msgId}`;
            let cache = botMessageCaches.get(this);
            if (!cache) {
              cache = new Map();
              botMessageCaches.set(this, cache);
            }
            const cached = cache.get(cacheKey);
            const fresh = attempt > 0 && !!chunkState.refRefresh;
            const ttl = Number(this.tuning?.msgCacheTtlMs) || DEFAULT_TUNING.msgCacheTtlMs;
            if (!fresh && cached && Date.now() - cached.at < ttl) {
              msg = cached.msg;
            } else {

              const pendingKey = 'bot:' + cacheKey;
              let pending = pendingMessageRefreshes.get(this);
              if (!pending) { pending = new Map(); pendingMessageRefreshes.set(this, pending); }
              let refresh = pending.get(pendingKey);
              if (!refresh) {
                refresh = (async (): Promise<TgMessage> => {
                  const peer = await manager.resolvePeerForBot(session, this._peerFor(part.chat), isCancelled, undefined, true);
                  const [botMessage] = await session.client.getMessages(peer, { ids: [part.msgId] });
                  if (!botMessage || botMessage.id !== part.msgId || !botMessage.media || !(botMessage.media.document || botMessage.media.photo)) {
                    throw Object.assign(new Error('Mensagem ' + part.msgId + ' indisponível para ' + entry!.name), { code: 'ENOENT' });
                  }
                  cache!.set(cacheKey, { msg: botMessage, at: Date.now() });
                  while (cache!.size > 512) cache!.delete(cache!.keys().next().value!);
                  return botMessage;
                })();
                pending.set(pendingKey, refresh);
              }
              try { msg = await refresh; }
              finally { if (pending.get(pendingKey) === refresh) pending.delete(pendingKey); }
            }
          }

          if (chunkState.refRefresh) chunkState.refRefresh = false;
          const { dcId: docDc, loc } = this._fileLocation(msg, part);
          const sender = await client.getSender(chunkState.dcId || docDc);
          const res = await client.invokeWithSender(new Api.upload.GetFile({
            location: loc,
            offset: bigInt(offset),
            limit: CHUNK_SIZE,
            precise: false,
            cdnSupported,
          }), sender);
          if (isCdnRedirect(res)) {
            try {
              return validateChunkBytes(await fetchCdnChunk(client, res, offset), part, offset);
            } catch {
              cdnSupported = false;
              const fallbackRes = await client.invokeWithSender(new Api.upload.GetFile({
                location: loc,
                offset: bigInt(offset),
                limit: CHUNK_SIZE,
                precise: false,
                cdnSupported: false,
              }), sender) as { bytes: Uint8Array };
              return validateChunkBytes(Buffer.from(fallbackRes.bytes), part, offset);
            }
          }
          return validateChunkBytes(Buffer.from((res as { bytes: Uint8Array }).bytes), part, offset);
        } finally {
          if (entry) botPool.releaseEntry(entry);
        }
      }, 0, isCancelled);
      await limiter.byteBucket?.consume(buf.length);
      limiter.notifySuccess();
      return buf;
    } catch (e) {
      lastError = e;
      if (isFileReferenceError(e)) this.log(JSON.stringify({ event: 'telegram.reference.refresh', correlationId, msgId: part.msgId, offset, attempt: attempt + 1, account: entry?.name || 'primary', result: 'requested' }));
      const err = e as { seconds?: number; code?: string; errorMessage?: string; message?: string };
      const text = String(err?.errorMessage || err?.message || e);
      if (entry && !entry.isPrimary && (/CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|USER_BANNED_IN_CHANNEL/i.test(text) || SESSION_REVOKED_RE.test(text) || isPermanentBotAuthError(e))) {
        botPool.disableBot(entry.id, text);
        this.log('Download: ' + entry.name + ' sem acesso ou sess?o inv?lida; removido da rota??o de leitura.');
        continue;
      }
      if (entry && !entry.isPrimary && TRANSIENT_NET_RE.test(text)) {
        try { await botPool.recoverAfterTimeout(entry, isCancelled, Number(this.tuning?.partSendTimeoutMs) || 45_000); continue; }
        catch (recoveryError) {
          if (isPermanentBotAuthError(recoveryError)) {
            botPool.disableBot(entry.id, text);
            continue;
          }
          throw recoveryError;
        }
      }
      const floodSeconds = getFloodWaitSeconds(e);
      if (floodSeconds > 0) {
        if (entry && !entry.isPrimary) { botPool.reportFlood(entry.id, floodSeconds, entry.pool); continue; }
        limiter.notifyFlood(floodSeconds);
      }
      await this._handleChunkError(e, attempt, chunkState, isCancelled);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Falha ao baixar trecho');
};

TelegramStorage.prototype._previewKey = function (this: TelegramStorage, part: IndexPart, isEncrypted = false): string {
  const ref = part.chat;
  const id = part.msgId;
  const thumb = part && part.thumb ? `:${part.thumb}` : '';
  const base = `${partCacheScope(ref)}:${id}${thumb}`;
  return isEncrypted ? `${base}:enc` : base;
};

TelegramStorage.prototype._isCacheableChunk = function (this: TelegramStorage, part: IndexPart, offset: number, isEncrypted = false): boolean {
  if (!this.previews) return false;
  if (offset === 0) return true;
  const size = part.encSize || part.size || 0;
  if (size && offset === Math.floor((size - 1) / CHUNK_SIZE) * CHUNK_SIZE) return true;
  if (isEncrypted) return false;
  const regionSet = this._peRegions.get(this._previewKey(part, false));
  return !!regionSet && regionSet.has(offset);
};

TelegramStorage.prototype._recordPeRegion = function (this: TelegramStorage, part: IndexPart, buf0: Buffer): number[] {
  const region = findPeIconRegion(buf0);
  if (!region) return [];
  const size = part.encSize || part.size || 0;
  const offsets: number[] = [];
  for (let o = Math.floor(region.inicio / CHUNK_SIZE) * CHUNK_SIZE; o < region.inicio + region.tam && offsets.length < 6; o += CHUNK_SIZE) {
    if (o > 0 && (!size || o < size)) offsets.push(o);
  }
  if (offsets.length) this._peRegions.set(this._previewKey(part, false), new Set(offsets));
  return offsets;
};

TelegramStorage.prototype._trecho = async function (this: TelegramStorage, part: IndexPart, offset: number, state: ChunkState, isEncrypted = !!(part && typeof part === 'object' && part.encSize), isCancelled?: IsCancelledFn): Promise<Buffer> {
  const cacheKey = this._previewKey(part, isEncrypted);
  const raCache = getReadAheadCache(this);
  const raKey = `${cacheKey}:${offset}`;
  const raEntry = raCache.get(raKey);
  if (raEntry) {
    raCache.delete(raKey);
    if (Date.now() - raEntry.at <= READ_AHEAD_TTL_MS) {
      try {
        return await raEntry.promise;
      } catch {
        // Ignore failed read-ahead and fetch synchronously on the requested path.
      }
    }
  }
  if (this.previews) {
    const cached = await this.previews.read(cacheKey, offset);
    if (cached) {
      if (offset === 0 && !isEncrypted) this._recordPeRegion(part, cached);
      return cached;
    }
  }
  if (!this._chunkInFlight) this._chunkInFlight = new Map();
  const existing = this._chunkInFlight.get(raKey);
  if (existing) return existing;
  const pending = this._getChunk(part, offset, state, isCancelled);
  this._chunkInFlight.set(raKey, pending);
  try {
    const buf = await pending;
    if (offset === 0 && this.previews && !isEncrypted) this._recordPeRegion(part, buf);
    if (this._isCacheableChunk(part, offset, isEncrypted)) this.previews?.write(cacheKey, offset, buf).catch(() => {});
    return buf;
  } finally {
    if (this._chunkInFlight.get(raKey) === pending) this._chunkInFlight.delete(raKey);
  }
};

/** Reads plaintext bytes [start, end] (inclusive) from a part, decrypting 1 MiB blocks when cryptoCtx is given. */
TelegramStorage.prototype.readRange = async function* (this: TelegramStorage, part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null, isCancelled?: IsCancelledFn): AsyncGenerator<Buffer> {
  if (end < start) return;
  if (cryptoCtx) {
    yield* readEncryptedRange(this, part, start, end, cryptoCtx, isCancelled);
    return;
  }
  if (typeof part === 'object' && part.encSize) {
    throw Object.assign(new Error('Arquivo cifrado requer chave do cofre'), { code: 'ELOCKED' });
  }
  yield* readPlainRange(this, part, start, end, isCancelled);
};