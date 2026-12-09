'use strict';
// Shared pure builders that turn index nodes and disk scans into planner
// snapshot entries. Both the Electron runtime and the headless runtime feed
// the same planner, so the entry shapes live exactly once, here.

import type { IndexNode } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import type { SyncSnapshotEntry } from './sync-planner';

/** Remote snapshot entry for one index node, with metadata trust computed. */
export function indexNodeEntry(node: IndexNode): SyncSnapshotEntry {
  const parts = Array.isArray(node.parts) ? node.parts : [];
  const partSizesValid = parts.every((part) => Number.isSafeInteger(part.msgId) && part.msgId > 0
    && !!part.chat && typeof part.chat.type === 'string'
    && typeof part.size === 'number' && Number.isFinite(part.size) && part.size >= 0);
  const size = typeof node.size === 'number' && Number.isFinite(node.size) && node.size >= 0
    ? node.size
    : parts.reduce((sum, part) => sum + (Number(part.size) || 0), 0);
  const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) && node.mtime >= 0 ? node.mtime : undefined;
  const encryptedParts = parts.some((part) => typeof part.encSize === 'number' && part.encSize > (part.size || 0));
  return {
    path: node.path,
    type: node.type === 'dir' ? 'dir' : 'file',
    exists: true,
    size,
    mtimeMs,
    fileId: node.fileId,
    remoteVersion: indexNodeVersionToken(node),
    metadataKnown: node.type === 'dir' || (mtimeMs !== undefined && partSizesValid
      && (size === 0 || parts.length > 0)
      && (!encryptedParts || (!!node.wrappedKey && typeof node.fileId === 'string' && node.fileId.length > 0))),
  };
}

/** Local-index snapshot entry for one index node (trusted by construction). */
export function localIndexEntryFromNode(node: IndexNode): SyncSnapshotEntry {
  return {
    path: node.path,
    type: node.type === 'dir' ? 'dir' : 'file',
    exists: true,
    size: typeof node.size === 'number' && Number.isFinite(node.size) ? node.size : undefined,
    mtimeMs: typeof node.mtime === 'number' && Number.isFinite(node.mtime) ? node.mtime : undefined,
    fileId: node.fileId,
    remoteVersion: indexNodeVersionToken(node),
    metadataKnown: true,
  };
}

export interface DiskSnapshotInput {
  path: string;
  type: SyncSnapshotEntry['type'];
  size: number;
  mtimeMs: number;
  metadataKnown: boolean;
}

/** Snapshot entry for one ordinary file found by a disk scan. */
export function diskEntryToSnapshotEntry(entry: DiskSnapshotInput): SyncSnapshotEntry {
  return {
    path: entry.path,
    type: entry.type,
    exists: true,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    metadataKnown: entry.metadataKnown,
  };
}

/** Base entry whose local and remote bases both start at the node's fingerprint. */
export function baseEntryFromIndexNode(node: IndexNode): SyncSnapshotEntry {
  const entry = indexNodeEntry(node);
  return {
    ...entry,
    localBase: { size: entry.size, mtimeMs: entry.mtimeMs },
    remoteBase: { size: entry.size, mtimeMs: entry.mtimeMs },
  };
}
