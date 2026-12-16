'use strict';

import * as cryptoMod from '../crypto';
import type { BlockDescriptor } from '../crypto';
import type { IndexPart } from '../index-store';
import type { TelegramStorage } from './storage';
import type { ChunkState, CryptoContext } from './protocol';
import { CHUNK_SIZE, partCacheScope } from './protocol';

const READ_AHEAD_CHUNKS = 3; // 3 MiB sequential read-ahead window (2-4 MiB)
const READ_AHEAD_MAX_ENTRIES = 8;
export const READ_AHEAD_TTL_MS = 15000;
// F4: sequential-read cursors were never deleted (1 entry per part read,
// forever). Cap with FIFO eviction; an evicted cursor only loses the
// sequential start hint (read-ahead simply does not fire), never data.
export const SEQ_CURSOR_MAX_ENTRIES = 1024;

export interface ReadAheadEntry {
  promise: Promise<Buffer>;
  at: number;
}

export function decryptBlockSlice(blk: BlockDescriptor, buf: Buffer, cryptoCtx: CryptoContext): Buffer {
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

export async function decryptBlockWithRetry(
  storage: TelegramStorage,
  part: IndexPart,
  blk: BlockDescriptor,
  encBuf: Buffer,
  state: ChunkState,
  cryptoCtx: CryptoContext,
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

export function getReadAheadCache(storage: TelegramStorage): Map<string, ReadAheadEntry> {
  if (!storage._readAheadCache) storage._readAheadCache = new Map();
  return storage._readAheadCache;
}

export function getReadSeqCursor(storage: TelegramStorage): Map<string, number> {
  if (!storage._readSeqCursor) storage._readSeqCursor = new Map();
  return storage._readSeqCursor;
}

export function safePreviewKey(storage: TelegramStorage, part: IndexPart, isEncrypted: boolean): string {
  if (typeof storage._previewKey === 'function') return storage._previewKey(part, isEncrypted);
  return `${partCacheScope(part.chat)}:${part.msgId}${isEncrypted ? ':e' : ''}`;
}

export function readAheadKey(storage: TelegramStorage, part: IndexPart, offset: number, isEncrypted: boolean): string {
  return `${safePreviewKey(storage, part, isEncrypted)}:${offset}`;
}

export function pruneReadAhead(cache: Map<string, ReadAheadEntry>, now: number): void {
  for (const [key, entry] of cache) {
    if (now - entry.at > READ_AHEAD_TTL_MS) cache.delete(key);
  }
  while (cache.size >= READ_AHEAD_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function scheduleReadAhead(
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

export function isSequentialStart(storage: TelegramStorage, part: IndexPart, start: number, isEncrypted: boolean): boolean {
  const cursorMap = getReadSeqCursor(storage);
  const partKey = safePreviewKey(storage, part, isEncrypted);
  const prevEnd = cursorMap.get(partKey);
  return prevEnd !== undefined && start === prevEnd + 1;
}

export function updateSequentialCursor(storage: TelegramStorage, part: IndexPart, end: number, isEncrypted: boolean): void {
  const cursorMap = getReadSeqCursor(storage);
  const key = safePreviewKey(storage, part, isEncrypted);
  // Refresh order on rewrite so FIFO evicts the least-recently-read part.
  cursorMap.delete(key);
  cursorMap.set(key, end);
  while (cursorMap.size > SEQ_CURSOR_MAX_ENTRIES) {
    const oldest = cursorMap.keys().next().value;
    if (oldest === undefined) break;
    cursorMap.delete(oldest);
  }
}
