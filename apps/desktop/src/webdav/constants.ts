// WebDAV server constants. Values are part of the on-the-wire/storage contract.
import { PLAIN_BLOCK_SIZE } from '../crypto';

// Legacy chunk: files already on Telegram were split at 1800 blocks. Never change
// this value — reads of old files depend on it staying as-is.
export const PART_SIZE_BLOCKS = 1800; // 1800 * 1 MiB = 1,887,436,800 encrypted bytes (< 2 GB Telegram limit)
export const PART_PLAIN_MAX = PART_SIZE_BLOCKS * PLAIN_BLOCK_SIZE;

// Configurable chunk sizes for NEW uploads (KiB). 20 MiB keeps a failed chunk
// cheap to re-send; 100 MiB trades resume granularity for fewer Telegram messages.
export const CHUNK_SIZE_KIB_VALID: readonly number[] = [20480, 102400];
export const CHUNK_SIZE_KIB_DEFAULT = 20480; // 20 MiB

/** Plaintext byte cap for one chunk, given the user's configured size in KiB. */
export function partPlainMaxFor(chunkSizeKib: number): number {
  const kib = CHUNK_SIZE_KIB_VALID.includes(chunkSizeKib) ? chunkSizeKib : CHUNK_SIZE_KIB_DEFAULT;
  return Math.floor(kib / 1024) * PLAIN_BLOCK_SIZE;
}

export const FAKE_TOTAL_BYTES = 1024 ** 5; // 1 PB: Windows Explorer displays drive as practically infinite

export const DAV_ALLOW_HEADER = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK';

export const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

export const ERROR_STATUS_MAP: Record<string, number> = {
  ENOENT: 404,
  EEXIST: 412,
  EISDIR: 405,
  ENOTDIR: 409,
  EPERM: 403,
  EINVAL: 400,
  ELOCKED: 423,
  ECONNABORTED: 499,
};

export const XML_ESCAPE_MAP: Record<string, string> = { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' };