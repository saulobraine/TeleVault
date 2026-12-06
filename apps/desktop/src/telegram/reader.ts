'use strict';
// Read path: message cache, file locations, chunk retries and decrypted range streaming.
import { Api } from 'telegram';
import bigInt = require('big-integer');
import * as cryptoMod from '../crypto';
import type { BlockDescriptor } from '../crypto';
import type { IndexPart, ChatRef } from '../index-store';
import { TelegramStorage } from './storage';
import type { TgMessage, ChunkState, CryptoContext } from './protocol';
import { CHUNK_SIZE, sleep, partCacheScope } from './protocol';
import { DEFAULT_TUNING } from '../tuning';
import { findPeIconRegion, selectLargestPhoto } from './media-info';

declare module './storage' {
  interface TelegramStorage {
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
    const cacheKey = storage._previewKey(part, true);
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
    const plainBuf = await decryptBlockWithRetry(storage, part, blk, encBuf, state, cryptoCtx);
    if (blk.sliceStart < blk.sliceEnd) yield plainBuf.subarray(blk.sliceStart, blk.sliceEnd);
  }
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
    const s = Math.max(start - o, 0);
    const e = Math.min(end - o + 1, buf.length);
    if (s < e) yield buf.subarray(s, e);
    if (buf.length < CHUNK_SIZE) break;
  }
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

TelegramStorage.prototype._getChunk = async function (this: TelegramStorage, part: IndexPart, offset: number, state: ChunkState): Promise<Buffer> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const msg = await this._getMessage(part, attempt > 0 && !!state.refRefresh);
      const { dcId: docDc, loc } = this._fileLocation(msg, part);
      const sender = await this.client.getSender(state.dcId || docDc);
      const res = await this.client.invokeWithSender(new Api.upload.GetFile({
        location: loc,
        offset: bigInt(offset),
        limit: CHUNK_SIZE,
        precise: false,
        cdnSupported: false,
      }), sender) as { bytes: Uint8Array };
      return Buffer.from(res.bytes);
    } catch (e) {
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