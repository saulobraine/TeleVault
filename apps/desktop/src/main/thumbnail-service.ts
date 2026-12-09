'use strict';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { IndexPart } from '../index-store';
import type { TelegramStorage } from '../telegram';

export const MAX_THUMBNAIL_BYTES = 256 * 1024;
const MAX_LOCAL_PREVIEW_BYTES = 256 * 1024;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;

export interface ThumbnailResult {
  ok: boolean;
  /** Opaque SHA-256 revision from non-secret index content/parts fields. */
  version?: string;
  dataUrl?: string;
  source?: 'telegram-cached' | 'local-small-image';
  reason?: 'not-found' | 'not-cached' | 'unsafe-placeholder' | 'unsupported' | 'cancelled';
}

export interface ThumbnailServiceDeps {
  getIndexNode: (indexPath: string) => { type: string; parts?: IndexPart[]; fileId?: string; size?: number; mtime?: number } | null;
  getTelegram: () => Pick<TelegramStorage, 'getCachedThumbnail'> | null;
  getLocalPath: (relPath: string) => string | null;
  isPlaceholder: (relPath: string) => Promise<boolean | null>;
  readLocalImage?: (absolutePath: string, maxBytes: number) => Promise<Buffer | null>;
}

interface CachedThumb { fingerprint: string; dataUrl: string; at: number }

function stringified(value: unknown): unknown {
  return value == null ? value : String(value);
}

export function thumbnailVersion(node: { parts?: IndexPart[]; fileId?: string; size?: number; mtime?: number }): string {
  const parts = (node.parts ?? []).map((part) => ({
    msgId: stringified(part.msgId),
    size: stringified(part.size),
    encSize: stringified(part.encSize),
    thumb: part.thumb,
    chat: part.chat ? { type: part.chat.type, id: String(part.chat.id ?? ''), hash: String(part.chat.hash ?? '') } : null,
  }));
  return crypto.createHash('sha256').update(JSON.stringify({
    fileId: node.fileId ?? null,
    size: node.size == null ? null : String(node.size),
    mtime: node.mtime == null ? null : String(node.mtime),
    parts,
  })).digest('hex');
}

async function readSmallLocalImage(localPath: string, maxBytes: number): Promise<Buffer | null> {
  const handle = await fs.open(localPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return bytesRead === stat.size ? buffer : null;
  } finally {
    await handle.close();
  }
}

function sniffImage(data: Buffer): string | null {
  if (!data.length || data.length > MAX_THUMBNAIL_BYTES) return null;
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.length >= 6 && (data.toString('ascii', 0, 6) === 'GIF87a' || data.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  return null;
}

function cleanRelativePath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes(':') || raw.startsWith('\\') || raw.startsWith('//')) return null;
  const segments = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/');
  if (!segments.length || segments.some((part) => !part || part === '.' || part === '..')) return null;
  return segments.join('/');
}

/** Only returns bounded image bytes from Telegram's metadata-cached thumb or a proven ordinary local file. */
export class ThumbnailService {
  private readonly _deps: ThumbnailServiceDeps;
  private readonly _cache = new Map<string, CachedThumb>();

  constructor(deps: ThumbnailServiceDeps) { this._deps = deps; }

  async get(rawPath: string, signal?: AbortSignal): Promise<ThumbnailResult> {
    if (signal?.aborted) return { ok: false, reason: 'cancelled' };
    const relPath = cleanRelativePath(rawPath);
    if (!relPath) return { ok: false, reason: 'not-found' };
    const indexPath = `/${relPath}`;
    const node = this._deps.getIndexNode(indexPath);
    if (!node || node.type !== 'file') return { ok: false, reason: 'not-found' };
    const now = Date.now();
    const fingerprint = thumbnailVersion(node);
    const cached = this._cache.get(indexPath);
    if (cached && cached.fingerprint === fingerprint && now - cached.at < CACHE_TTL_MS) {
      // No TTL slide on hit: the window is absolute from the cache write, so a
      // local source changed outside the index can serve stale for at most
      // CACHE_TTL_MS. Only the LRU insertion order is refreshed.
      // Refresh Map insertion order for LRU eviction.
      this._cache.delete(indexPath);
      this._cache.set(indexPath, cached);
      return { ok: true, version: fingerprint, dataUrl: cached.dataUrl };
    }
    this._cache.delete(indexPath);

    const telegram = this._deps.getTelegram();
    if (telegram) {
      for (const part of node.parts ?? []) {
        if (signal?.aborted) return { ok: false, reason: 'cancelled' };
        try {
          const thumb = await telegram.getCachedThumbnail(part, signal);
          if (signal?.aborted) return { ok: false, reason: 'cancelled' };
          if (!thumb) continue;
          const mime = sniffImage(thumb.data);
          if (!mime || mime !== thumb.mime) continue;
          return this._cacheResult(indexPath, fingerprint, thumb.data, mime, 'telegram-cached');
        } catch {
          if (signal?.aborted) return { ok: false, reason: 'cancelled' };
        }
      }
    }

    const localPath = this._deps.getLocalPath(relPath);
    if (!localPath) return { ok: false, reason: 'not-cached' };
    // In native Cloud Files mode this probe MUST precede stat/open: placeholders
    // (including hydrated placeholders) are never read for UI thumbnail creation.
    const placeholder = await this._deps.isPlaceholder(relPath).catch(() => null);
    if (signal?.aborted) return { ok: false, reason: 'cancelled' };
    if (placeholder !== false) return { ok: false, reason: placeholder === true ? 'unsafe-placeholder' : 'not-cached' };
    try {
      const data = this._deps.readLocalImage
        ? await this._deps.readLocalImage(localPath, MAX_LOCAL_PREVIEW_BYTES)
        : await readSmallLocalImage(localPath, MAX_LOCAL_PREVIEW_BYTES);
      if (!data) return { ok: false, reason: 'unsupported' };
      if (signal?.aborted) return { ok: false, reason: 'cancelled' };
      const mime = sniffImage(data);
      if (!mime || signal?.aborted) return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unsupported' };
      return this._cacheResult(indexPath, fingerprint, data, mime, 'local-small-image');
    } catch {
      return { ok: false, reason: 'not-cached' };
    }
  }

  private _cacheResult(indexPath: string, fingerprint: string, data: Buffer, mime: string, source: 'telegram-cached' | 'local-small-image'): ThumbnailResult {
    const dataUrl = `data:${mime};base64,${data.toString('base64')}`;
    this._cache.delete(indexPath);
    this._cache.set(indexPath, { fingerprint, dataUrl, at: Date.now() });
    while (this._cache.size > MAX_CACHE_ENTRIES) this._cache.delete(this._cache.keys().next().value!);
    return { ok: true, version: fingerprint, dataUrl, source };
  }
}

export function resolveLocalThumbnailPath(root: string, relative: string): string {
  return path.join(root, ...relative.split('/'));
}
