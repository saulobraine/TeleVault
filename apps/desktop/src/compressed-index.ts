// Index payload compression using zstd (TVLZ1 magic + version byte).
// Falls back to raw JSON when compression doesn't shrink the payload.
// Compatible with legacy TVLT1 outer container (raw JSON inner plaintext).

import * as util from 'node:util';
import * as zlib from 'node:zlib';

interface ZstdCapableZlib {
  zstdCompressSync?: (buf: Uint8Array) => Buffer;
  zstdDecompressSync?: (buf: Uint8Array, options?: { maxOutputLength: number }) => Buffer;
}

const zstdZlib: ZstdCapableZlib = zlib;
// zstd landed in node:zlib in recent Node versions; probe the function itself.
const ZSTD_AVAILABLE = typeof zstdZlib.zstdCompressSync === 'function';

export const COMPRESSED_INDEX_MAGIC = Buffer.from('TVLZ1', 'ascii');
export const COMPRESSED_INDEX_VERSION = 1;

/**
 * Ceiling for the decompressed index payload. The representative test index
 * (400 nodes) serializes to ~0.1 MiB, so 64 MiB covers ~280k nodes with wide
 * headroom while bounding allocation per sync cycle.
 * ponytail: fixed ceiling; upgrade path is real index-size telemetry.
 */
export const MAX_DECOMPRESSED_INDEX_BYTES = 64 * 1024 * 1024;

/** Typed failure when a compressed index declares or expands beyond the ceiling. */
export class IndexDecompressTooLargeError extends RangeError {
  readonly code = 'ERR_INDEX_DECOMPRESS_TOO_LARGE';
  readonly declaredSize: number;

  constructor(declaredSize: number) {
    super(`Índice descompactado excede o teto de ${MAX_DECOMPRESSED_INDEX_BYTES} bytes (${declaredSize} declarados)`);
    this.name = 'IndexDecompressTooLargeError';
    this.declaredSize = declaredSize;
  }
}

/** Checks if a buffer is a TVLZ1-compressed index payload. */
export function isCompressedIndexPayload(buf: unknown): boolean {
  if (!Buffer.isBuffer(buf) && !ArrayBuffer.isView(buf)) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return b.length >= 6 && b.subarray(0, 5).equals(COMPRESSED_INDEX_MAGIC) && b[5] === COMPRESSED_INDEX_VERSION;
}

/** Wraps a compressed payload with the TVLZ1 header. */
function wrapCompressed(compressed: Buffer): Buffer {
  const out = Buffer.allocUnsafe(6 + compressed.length);
  COMPRESSED_INDEX_MAGIC.copy(out, 0);
  out[5] = COMPRESSED_INDEX_VERSION;
  compressed.copy(out, 6);
  return out;
}

/** Compresses an index payload using zstd (synchronous). */
export function compressIndexPayload(raw: Buffer | Uint8Array): Buffer {
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (input.length === 0 || !ZSTD_AVAILABLE) return input;

  const compressed = zlib.zstdCompressSync(input);
  if (compressed.length >= input.length) return input;
  return wrapCompressed(compressed);
}

/** Declared decompressed size from the first zstd frame header, or null when absent. */
function declaredFrameSize(frame: Buffer): number | null {
  if (frame.length < 5) return null;
  if (frame.readUInt32LE(0) !== 0xfd2fb528) return null;
  const descriptor = frame[4];
  const singleSegment = (descriptor & 0x20) !== 0;
  const offset = 5 + (singleSegment ? 0 : 1);
  const fieldSize = frameContentSizeFieldSize(descriptor, singleSegment);
  if (fieldSize === 0) return null;
  if (frame.length < offset + fieldSize) return null;
  return readFrameContentSize(frame, offset, fieldSize);
}

function frameContentSizeFieldSize(descriptor: number, singleSegment: boolean): number {
  const sizeFlag = descriptor >> 6;
  if (sizeFlag === 1) return 2;
  if (sizeFlag === 2) return 4;
  if (sizeFlag === 3) return 8;
  return singleSegment ? 1 : 0;
}

function readFrameContentSize(frame: Buffer, offset: number, fieldSize: number): number {
  if (fieldSize === 1) return frame[offset];
  if (fieldSize === 2) return frame.readUInt16LE(offset) + 256;
  if (fieldSize === 4) return frame.readUInt32LE(offset);
  return Number(frame.readBigUInt64LE(offset));
}

function assertFrameWithinCap(frame: Buffer): void {
  const declaredSize = declaredFrameSize(frame);
  if (declaredSize === null) return;
  if (declaredSize > MAX_DECOMPRESSED_INDEX_BYTES) throw new IndexDecompressTooLargeError(declaredSize);
}

function asTooLargeError(error: unknown, frame: Buffer): Error {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== 'ERR_BUFFER_TOO_LARGE') return error instanceof Error ? error : new Error(String(error));
  return new IndexDecompressTooLargeError(declaredFrameSize(frame) ?? MAX_DECOMPRESSED_INDEX_BYTES + 1);
}

function decompressFrameWithinCap(frame: Buffer): Buffer {
  assertFrameWithinCap(frame);
  try {
    return zlib.zstdDecompressSync(frame, { maxOutputLength: MAX_DECOMPRESSED_INDEX_BYTES });
  } catch (error) {
    throw asTooLargeError(error, frame);
  }
}

/** Decompresses a TVLZ1 payload or passes through raw JSON/legacy buffers (synchronous). */
export function decompressIndexPayload(buf: Buffer | Uint8Array): Buffer {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!isCompressedIndexPayload(input) || !ZSTD_AVAILABLE) return input;
  return decompressFrameWithinCap(input.subarray(6));
}

/** Async compress using util.promisify(zlib.zstdCompress). */
export async function compressIndexPayloadAsync(raw: Buffer | Uint8Array): Promise<Buffer> {
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (input.length === 0 || !ZSTD_AVAILABLE) return input;

  const zstdCompressAsync = util.promisify(zlib.zstdCompress);
  const compressed = await zstdCompressAsync(input);
  if (compressed.length >= input.length) return input;
  return wrapCompressed(compressed);
}

/** Async decompress using util.promisify(zlib.zstdDecompress); passes through raw/legacy buffers. */
export async function decompressIndexPayloadAsync(buf: Buffer | Uint8Array): Promise<Buffer> {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!isCompressedIndexPayload(input) || !ZSTD_AVAILABLE) return input;

  const frame = input.subarray(6);
  assertFrameWithinCap(frame);
  const zstdDecompressAsync = util.promisify(zlib.zstdDecompress) as (
    buf: Uint8Array,
    options?: { maxOutputLength: number },
  ) => Promise<Buffer>;
  try {
    return await zstdDecompressAsync(frame, { maxOutputLength: MAX_DECOMPRESSED_INDEX_BYTES });
  } catch (error) {
    throw asTooLargeError(error, frame);
  }
}