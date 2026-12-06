// Index payload compression using zstd (TVLZ1 magic + version byte).
// Falls back to raw JSON when compression doesn't shrink the payload.
// Compatible with legacy TVLT1 outer container (raw JSON inner plaintext).

import * as zlib from 'node:zlib';

interface ZstdCapableZlib {
  zstdCompressSync?: (buf: Uint8Array) => Buffer;
  zstdDecompressSync?: (buf: Uint8Array) => Buffer;
}

const zstdZlib: ZstdCapableZlib = zlib;
// zstd landed in node:zlib in recent Node versions; probe the function itself.
const ZSTD_AVAILABLE = typeof zstdZlib.zstdCompressSync === 'function';

export const COMPRESSED_INDEX_MAGIC = Buffer.from('TVLZ1', 'ascii');
export const COMPRESSED_INDEX_VERSION = 1;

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

/** Decompresses a TVLZ1 payload or passes through raw JSON/legacy buffers (synchronous). */
export function decompressIndexPayload(buf: Buffer | Uint8Array): Buffer {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!isCompressedIndexPayload(input) || !ZSTD_AVAILABLE) return input;
  return zlib.zstdDecompressSync(input.subarray(6));
}

/** Async compress; falls back to the synchronous path when the sync call is unavailable. */
export async function compressIndexPayloadAsync(raw: Buffer | Uint8Array): Promise<Buffer> {
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (input.length === 0 || !ZSTD_AVAILABLE) return input;

  const compressed = await new Promise<Buffer>((resolve, reject) => {
    zlib.zstdCompress(input, (err: Error | null, result: Buffer) => (err ? reject(err) : resolve(result)));
  });
  if (compressed.length >= input.length) return input;
  return wrapCompressed(compressed);
}

/** Async decompress; passes through raw/legacy buffers. */
export async function decompressIndexPayloadAsync(buf: Buffer | Uint8Array): Promise<Buffer> {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!isCompressedIndexPayload(input) || !ZSTD_AVAILABLE) return input;

  return new Promise<Buffer>((resolve, reject) => {
    zlib.zstdDecompress(input.subarray(6), (err: Error | null, result: Buffer) => (err ? reject(err) : resolve(result)));
  });
}