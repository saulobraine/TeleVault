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
import { CHUNK_SIZE, sleep, partCacheScope } from './protocol';
import { ChunkRateLimiter } from '../chunk-rate-limiter';
import { DEFAULT_TUNING } from '../tuning';
import { findPeIconRegion, selectLargestPhoto } from './media-info';

const READ_AHEAD_CHUNKS = 3; // 3 MiB sequential read-ahead window (2-4 MiB)
const READ_AHEAD_MAX_ENTRIES = 8;
const READ_AHEAD_TTL_MS = 15000;

interface ReadAheadEntry {
  promise: Promise<Buffer>;
  at: number;
}

interface CdnRedirectShape {
  dcId: number;
  fileToken: Uint8Array;
  encryptionKey: Uint8Array;
  encryptionIv: Uint8Array;
}

declare module './storage' {
  interface TelegramStorage {
    _downloadLimiter?: ChunkRateLimiter;
    _readAheadCache?: Map<string, ReadAheadEntry>;
    _readSeqCursor?: Map<string, number>;
    _downloadLimiterFor(): ChunkRateLimiter;
    _getMessage(part: IndexPart, fresh: boolean): Promise<TgMessage>;
    _fileLocation(msg: TgMessage, part: IndexPart): { dcId?: number; loc: Api.InputDocumentFileLocation | Api.InputPhotoFileLocation };
    _handleChunkError(err: unknown, attempt: number, state: ChunkState): Promise<void>;
    _getChunk(part: IndexPart, offset: number, state: ChunkState): Promise<Buffer>;
    _previewKey(part: IndexPart, isEncrypted?: boolean): string;
    _isCacheableChunk(part: IndexPart, offset: number, isEncrypted?: boolean): boolean;
    _recordPeRegion(part: IndexPart, buf0: Buffer): number[];
    _trecho(part: IndexPart, offset: number, state: ChunkState, isEncrypted?: boolean): Promise<Buffer>;
    readRange(part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null): AsyncGenerator<Buffer>;
  }
}

function decryptBlockSlice(blk: BlockDescriptor, buf: Buffer, cryptoCtx: CryptoContext): Buffer {
  if (buf.length < blk.encLength) {
    throw new Error(`Bloco cifrado incompleto no offset ${blk.encOffset}`);
  }
  const slice = buf.length > blk.encLength ? buf.subarray(0, blk.encLength) : buf;
  return cryptoMod.decryptBlock(cryptoCtx.fileKey, slice, {
    fileId: cryptoCtx.fileId,
    partIndex: cryptoCtx.partIndex ?? 0,
    blockIndex: blk.blockIndex,
    plainLen: slice.length - cryptoMod.OVERHEAD,
  });
}

async function decryptBlockWithRetry(
  storage: TelegramStorage,
  part: IndexPart,
  blk: BlockDescriptor,
  encBuf: Buffer,
  state: ChunkState,
  cryptoCtx: CryptoContext
): Promise<Buffer> {
  try {
    return decryptBlockSlice(blk, encBuf, cryptoCtx);
  } catch (err) {
    const previews = storage.previews;
    const cacheKey = safePreviewKey(storage, part, true);
    const removed = previews && cacheKey && typeof previews.remove === 'function'
      ? await previews.remove(cacheKey, blk.encOffset)
      : false;
    if (!removed) throw err;
    const freshBuf = await storage._getChunk(part, blk.encOffset, state);
    const plainBuf = decryptBlockSlice(blk, freshBuf, cryptoCtx);
    if (storage._isCacheableChunk(part, blk.encOffset, true)) {
      previews?.write(cacheKey, blk.encOffset, freshBuf).catch(() => {});
    }
    return plainBuf;
  }
}

function getReadAheadCache(storage: TelegramStorage): Map<string, ReadAheadEntry> {
  if (!storage._readAheadCache) storage._readAheadCache = new Map();
  return storage._readAheadCache;
}

function getReadSeqCursor(storage: TelegramStorage): Map<string, number> {
  if (!storage._readSeqCursor) storage._readSeqCursor = new Map();
  return storage._readSeqCursor;
}

function safePreviewKey(storage: TelegramStorage, part: IndexPart, isEncrypted: boolean): string {
  if (typeof storage._previewKey === 'function') return storage._previewKey(part, isEncrypted);
  return `${partCacheScope(part.chat)}:${part.msgId}${isEncrypted ? ':e' : ''}`;
}

function readAheadKey(storage: TelegramStorage, part: IndexPart, offset: number, isEncrypted: boolean): string {
  return `${safePreviewKey(storage, part, isEncrypted)}:${offset}`;
}

function pruneReadAhead(cache: Map<string, ReadAheadEntry>, now: number): void {
  for (const [key, entry] of cache) {
    if (now - entry.at > READ_AHEAD_TTL_MS) cache.delete(key);
  }
  while (cache.size >= READ_AHEAD_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function scheduleReadAhead(
  storage: TelegramStorage,
  part: IndexPart,
  lastRequestedOffset: number,
  isEncrypted: boolean,
): void {
  if (typeof storage._getChunk !== 'function') return;
  const maxBytes = typeof part.encSize === 'number' && part.encSize > 0
    ? part.encSize
    : (typeof part.size === 'number' ? part.size : 0);
  const cache = getReadAheadCache(storage);
  const now = Date.now();
  pruneReadAhead(cache, now);
  for (let i = 1; i <= READ_AHEAD_CHUNKS; i++) {
    const nextOffset = lastRequestedOffset + i * CHUNK_SIZE;
    if (maxBytes > 0 && nextOffset >= maxBytes) break;
    const key = readAheadKey(storage, part, nextOffset, isEncrypted);
    if (cache.has(key)) continue;
    const promise = storage._getChunk(part, nextOffset, {});
    promise.catch(() => {});
    cache.set(key, { promise, at: now });
  }
}

function isSequentialStart(storage: TelegramStorage, part: IndexPart, start: number, isEncrypted: boolean): boolean {
  const cursorMap = getReadSeqCursor(storage);
  const partKey = safePreviewKey(storage, part, isEncrypted);
  const prevEnd = cursorMap.get(partKey);
  return prevEnd !== undefined && start === prevEnd + 1;
}

function updateSequentialCursor(storage: TelegramStorage, part: IndexPart, end: number, isEncrypted: boolean): void {
  const cursorMap = getReadSeqCursor(storage);
  cursorMap.set(safePreviewKey(storage, part, isEncrypted), end);
}

async function* readEncryptedRange(
  storage: TelegramStorage,
  part: IndexPart,
  start: number,
  end: number,
  cryptoCtx: CryptoContext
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
      pending.push({ blk, promise: storage._trecho(part, blk.encOffset, state, true) });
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
  end: number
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
      pending.push({ o, promise: storage._trecho(part, o, state, false) });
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
  const cacheKey = `${partCacheScope(ref)}:${msgId}`;
  const cached = this._msgCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.at < (this.tuning ?? DEFAULT_TUNING).msgCacheTtlMs) return cached.msg;
  const [msg] = await this.client.getMessages(this._peerFor(ref), { ids: [msgId] });
  if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
    throw Object.assign(new Error(`Mensagem ${msgId} não encontrada (foi apagada no Telegram?)`), { code: 'ENOENT' });
  }
  this._msgCache.set(cacheKey, { msg, at: Date.now() });
  return msg;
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

TelegramStorage.prototype._handleChunkError = async function (this: TelegramStorage, err: unknown, attempt: number, state: ChunkState): Promise<void> {
  const e = err as { errorMessage?: string; code?: string; newDc?: number; seconds?: number };
  const msg = e.errorMessage || '';
  if (e.code === 'ENOENT') throw err;
  if (msg.startsWith('FILE_REFERENCE')) { state.refRefresh = true; return; }
  if (e.newDc || msg.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; return; }
  if (e.seconds) { await sleep(Math.min(e.seconds, 30) * 1000); return; }
  if (attempt < 4) { await sleep(500 * (attempt + 1)); return; }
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
  storage: TelegramStorage,
  redirect: CdnRedirectShape,
  offset: number,
): Promise<Buffer> {
  const cdnSender = await storage.client.getSender(redirect.dcId);
  const cdnRes = await storage.client.invokeWithSender(new Api.upload.GetCdnFile({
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
  const parallelism = Math.max(2, (this.tuning ?? DEFAULT_TUNING).readParallelism);
  this._downloadLimiter = new ChunkRateLimiter({
    maxConcurrency: parallelism,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 2000,
    floodIntervalMs: 400,
    floodMarginMs: 1000,
    cooldownMs: 3000,
  });
  return this._downloadLimiter;
};

TelegramStorage.prototype._getChunk = async function (this: TelegramStorage, part: IndexPart, offset: number, state: ChunkState): Promise<Buffer> {
  const limiter = this._downloadLimiterFor();
  let cdnSupported = true;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const msg = await this._getMessage(part, attempt > 0 && !!state.refRefresh);
      const { dcId: docDc, loc } = this._fileLocation(msg, part);
      const sender = await this.client.getSender(state.dcId || docDc);
      const res = await limiter.run(() => this.client.invokeWithSender(new Api.upload.GetFile({
        location: loc,
        offset: bigInt(offset),
        limit: CHUNK_SIZE,
        precise: false,
        cdnSupported,
      }), sender));
      if (isCdnRedirect(res)) {
        try {
          const cdnBuf = await limiter.run(() => fetchCdnChunk(this, res, offset));
          limiter.notifySuccess();
          return cdnBuf;
        } catch {
          cdnSupported = false;
          const fallbackRes = await limiter.run(() => this.client.invokeWithSender(new Api.upload.GetFile({
            location: loc,
            offset: bigInt(offset),
            limit: CHUNK_SIZE,
            precise: false,
            cdnSupported: false,
          }), sender)) as { bytes: Uint8Array };
          limiter.notifySuccess();
          return Buffer.from(fallbackRes.bytes);
        }
      }
      const directRes = res as { bytes: Uint8Array };
      limiter.notifySuccess();
      return Buffer.from(directRes.bytes);
    } catch (e) {
      const err = e as { seconds?: number; code?: string };
      if (err && (err.seconds || err.code === '420')) limiter.notifyFlood(err.seconds || 0);
      await this._handleChunkError(e, attempt, state);
    }
  }
  throw new Error('Falha ao baixar trecho');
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

TelegramStorage.prototype._trecho = async function (this: TelegramStorage, part: IndexPart, offset: number, state: ChunkState, isEncrypted = !!(part && typeof part === 'object' && part.encSize)): Promise<Buffer> {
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
  const buf = await this._getChunk(part, offset, state);
  if (offset === 0 && this.previews && !isEncrypted) this._recordPeRegion(part, buf);
  if (this._isCacheableChunk(part, offset, isEncrypted)) {
    this.previews?.write(cacheKey, offset, buf).catch(() => {});
  }
  return buf;
};

/** Reads plaintext bytes [start, end] (inclusive) from a part, decrypting 1 MiB blocks when cryptoCtx is given. */
TelegramStorage.prototype.readRange = async function* (this: TelegramStorage, part: IndexPart, start: number, end: number, cryptoCtx?: CryptoContext | null): AsyncGenerator<Buffer> {
  if (end < start) return;
  if (cryptoCtx) {
    yield* readEncryptedRange(this, part, start, end, cryptoCtx);
    return;
  }
  if (typeof part === 'object' && part.encSize) {
    throw Object.assign(new Error('Arquivo cifrado requer chave do cofre'), { code: 'ELOCKED' });
  }
  yield* readPlainRange(this, part, start, end);
};