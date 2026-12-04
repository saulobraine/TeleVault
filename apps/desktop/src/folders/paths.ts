'use strict';
// Folder/file path resolution for the folder-channel sync.
import path = require('node:path');
import { keyOf, normalizePath } from '../index-store';
import type { IndexStore, FolderChannelEntry } from '../index-store';
import { sanitizeFileName, ROOT_SYNC_FOLDER } from '../sync';
import type { TgMessage, ExtractedMediaInfo } from '../telegram';
import { CAPTION_WAIT_MS } from './constants';
import type { ChannelScanState } from './types';

export function topLevelFolder(p: unknown): string | null {
  const n = normalizePath(p);
  const seg = n.split('/')[1];
  if (!seg) return null;
  const top = '/' + seg;
  if (keyOf(top) === keyOf(ROOT_SYNC_FOLDER)) return null;
  return top;
}

export function uniqueDestPath(index: IndexStore, dest: string): string {
  if (!index.get(dest)) return dest;
  const ext = path.posix.extname(dest);
  const base = dest.slice(0, dest.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!index.get(candidate)) return candidate;
  }
}

export function resolveChannelMessageDest(
  entry: FolderChannelEntry,
  msg: TgMessage,
  info: ExtractedMediaInfo,
  state: ChannelScanState
): string | null {
  const caption = String(msg.message || '');
  const defaultDest = `${entry.path}/${sanitizeFileName(info.name, `arquivo_${msg.id}`)}`;
  if (!caption.startsWith('📁 ')) return defaultDest;
  if (/\(parte \d+\/\d+\)$/.test(caption)) return null;
  if (Date.now() - (msg.date || 0) * 1000 < CAPTION_WAIT_MS) {
    state.minDeferred = Math.min(state.minDeferred, msg.id);
    return null;
  }
  const rel = normalizePath(caption.slice(2).trim()).split('/').slice(2).join('/');
  if (!rel) return defaultDest;
  return `${entry.path}/${rel.split('/').map((s) => sanitizeFileName(s)).join('/')}`;
}