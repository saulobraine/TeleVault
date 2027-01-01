'use strict';

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'path';
import { Worker } from 'node:worker_threads';
import type { RawDiskEntry } from './cfapi-disk-scan-worker';
import type { DiskEntry, RemoteEntry } from '../cfapi/discovery';
import type { PinState } from '../cfapi/sync-journal';
import type { SidecarSender } from './cfapi-helpers';
import { isExcludedPath } from '../cfapi/sync-exclude';

const PLACEHOLDER_INFO_BATCH = 8;

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('Disk scan aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Disk scan aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

/** Runs SyncRoot disk traversal in an isolated worker thread so readdir/stat never block Electron's main thread. */
export function spawnDiskScanWorker(syncRootPath: string, signal?: AbortSignal): Promise<RawDiskEntry[]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Disk scan aborted')); return; }
    const workerPath = path.join(__dirname, 'cfapi-disk-scan-worker.js');
    const worker = new Worker(workerPath, { workerData: { syncRootPath } });
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => {
      // Terminate before rejecting so runtime cleanup does not race sidecar shutdown
      // against a still-running filesystem worker.
      void worker.terminate().then(
        () => finish(() => reject(new Error('Disk scan aborted'))),
        () => finish(() => reject(new Error('Disk scan aborted'))),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (msg: { ok?: boolean; entries?: RawDiskEntry[]; error?: string }) => {
      if (msg?.ok) {
        finish(() => resolve(Array.isArray(msg.entries) ? msg.entries : []));
        return;
      }
      finish(() => reject(new Error(msg?.error || 'Disk scan worker failed')));
    });
    worker.once('error', (err) => finish(() => reject(err)));
    worker.once('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error(`Disk scan worker exited with code ${code}`)));
    });
  });
}

/**
 * Whole milliseconds, the granularity the index already uses: the uploader
 * sends `Math.trunc(stat.mtimeMs)` in X-TeleVault-Source-Mtime-Ms and the
 * journal baseline stores it. NTFS reports sub-millisecond fractions
 * (e.g. 1798133791570.8435), so normalizing at this one boundary keeps
 * discovery, the periodic scan and the sync planner from seeing every
 * uploaded file as edited on each boot.
 */
function toWholeMilliseconds(mtimeMs: number): number {
  return Number.isFinite(mtimeMs) ? Math.trunc(mtimeMs) : 0;
}

async function queryFilePlaceholderEntry(raw: RawDiskEntry, send: SidecarSender, signal?: AbortSignal): Promise<DiskEntry> {
  const pendingInfo = send({ action: 'getPlaceholderInfo', path: raw.path }).catch(() => null);
  const info = await abortable(pendingInfo, signal) as {
    fileId?: string | null;
    localFileId?: string | null;
    pinState?: PinState;
    hydrated?: boolean;
    isPlaceholder?: boolean;
    exists?: boolean;
  } | null;
  const placeholderKnown = info?.exists === true && typeof info?.isPlaceholder === 'boolean';
  return {
    path: raw.path,
    type: 'file',
    size: raw.size,
    mtimeMs: toWholeMilliseconds(raw.mtimeMs),
    localFileId: info?.fileId ?? info?.localFileId ?? null,
    pinState: info?.pinState ?? 'unspecified',
    hydrated: info?.hydrated ?? true,
    isPlaceholder: info?.isPlaceholder,
    placeholderKnown,
  };
}

export interface DiskScanMeta {
  complete: boolean;
  partial: boolean;
  skippedDirs: number;
  skippedFiles: number;
  errors: string[];
}

export type DiskEntryList = DiskEntry[] & { scanMeta?: DiskScanMeta };

const MAX_SCAN_ERROR_SAMPLES = 20;

function recordScanIssue(meta: DiskScanMeta, kind: 'dir' | 'file', message: string): void {
  meta.complete = false;
  meta.partial = true;
  if (kind === 'dir') meta.skippedDirs++;
  if (kind === 'file') meta.skippedFiles++;
  if (meta.errors.length < MAX_SCAN_ERROR_SAMPLES) meta.errors.push(message);
}

export async function scanDiskEntriesWithMeta(
  syncRootPath: string,
  send: SidecarSender,
  scanWorker: (root: string, signal?: AbortSignal) => Promise<RawDiskEntry[]> = spawnDiskScanWorker,
  signal?: AbortSignal,
): Promise<{ entries: DiskEntry[]; meta: DiskScanMeta }> {
  const entries = await scanDiskEntries(syncRootPath, send, scanWorker, signal);
  const meta = entries.scanMeta ?? {
    complete: true,
    partial: false,
    skippedDirs: 0,
    skippedFiles: 0,
    errors: [],
  };
  return { entries, meta };
}

export async function scanDiskEntries(
  syncRootPath: string,
  send: SidecarSender,
  scanWorker: (root: string, signal?: AbortSignal) => Promise<RawDiskEntry[]> = spawnDiskScanWorker,
  signal?: AbortSignal,
): Promise<DiskEntryList> {
  const rawEntries = await scanWorker(syncRootPath, signal);
  const entries: DiskEntryList = [];
  const meta: DiskScanMeta = {
    complete: true,
    partial: false,
    skippedDirs: 0,
    skippedFiles: 0,
    errors: [],
  };
  const fileQueue: RawDiskEntry[] = [];
  const queryInfo = async (relPath: string): Promise<{
    exists?: boolean; isDir?: boolean; isPlaceholder?: boolean; hydrated?: boolean; fileId?: string | null;
    localFileId?: string | null; pinState?: PinState;
  } | null> => {
    const pending = send({ action: 'getPlaceholderInfo', path: relPath }).catch(() => null);
    return abortable(pending, signal) as Promise<{
      exists?: boolean; isDir?: boolean; isPlaceholder?: boolean; hydrated?: boolean; fileId?: string | null;
      localFileId?: string | null; pinState?: PinState;
    } | null>;
  };

  const walkEnumerableCloudFilesDirectory = async (relDir: string): Promise<void> => {
    if (signal?.aborted) throw new Error('Disk scan aborted');
    const absDir = path.join(syncRootPath, relDir);
    const info = await queryInfo(relDir);
    // Fail closed: do not touch an unknown/offline directory and never hydrate it.
    if (info?.exists !== true || info.isDir !== true || info.hydrated !== true) {
      recordScanIssue(meta, 'dir', `dir skipped: ${relDir} (exists=${String(info?.exists)} hydrated=${String(info?.hydrated)})`);
      return;
    }
    let children: fs.Dirent[];
    try { children = await fsp.readdir(absDir, { withFileTypes: true }); }
    catch (err) {
      recordScanIssue(meta, 'dir', `readdir failed: ${relDir} (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    for (const child of children) {
      if (signal?.aborted) throw new Error('Disk scan aborted');
      const childRel = path.posix.join(relDir, child.name);
      if (isExcludedPath(childRel) || child.isSymbolicLink?.()) continue;
      const childAbs = path.join(syncRootPath, childRel);
      if (child.isDirectory()) {
        const childInfo = await queryInfo(childRel);
        if (childInfo?.exists === true && childInfo.isDir === true && childInfo.hydrated === true) {
          entries.push({
            path: childRel,
            type: 'dir',
            size: 0,
            mtimeMs: 0,
            localFileId: childInfo.fileId ?? childInfo.localFileId ?? null,
            pinState: childInfo.pinState ?? 'unspecified',
            hydrated: true,
            isPlaceholder: childInfo.isPlaceholder,
            placeholderKnown: typeof childInfo.isPlaceholder === 'boolean',
          });
          await walkEnumerableCloudFilesDirectory(childRel);
        } else {
          recordScanIssue(meta, 'dir', `child dir skipped: ${childRel} (exists=${String(childInfo?.exists)} hydrated=${String(childInfo?.hydrated)})`);
        }
        continue;
      }
      try {
        const stat = await fsp.stat(childAbs);
        fileQueue.push({ path: childRel, type: 'file', size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (err) {
        recordScanIssue(meta, 'file', `stat failed: ${childRel} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  };

  for (const raw of rawEntries) {
    if (signal?.aborted) throw new Error('Disk scan aborted');
    if (raw.type === 'dir') {
      if (raw.cloudFilesReparsePoint) {
        await walkEnumerableCloudFilesDirectory(raw.path);
      } else {
        entries.push({ path: raw.path, type: 'dir', size: 0, mtimeMs: 0, localFileId: null, pinState: 'unspecified', hydrated: true });
      }
      continue;
    }
    fileQueue.push(raw);
  }

  for (let i = 0; i < fileQueue.length; i += PLACEHOLDER_INFO_BATCH) {
    if (signal?.aborted) throw new Error('Disk scan aborted');
    const batch = fileQueue.slice(i, i + PLACEHOLDER_INFO_BATCH);
    const resolved = await Promise.all(batch.map((item) => queryFilePlaceholderEntry(item, send, signal)));
    for (const item of resolved) {
      if (item.placeholderKnown === false) {
        recordScanIssue(meta, 'file', `placeholder probe unknown: ${item.path}`);
      }
    }
    entries.push(...resolved);
  }
  Object.defineProperty(entries, 'scanMeta', {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return entries;
}

export function normalizeRelPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) return '';
  return segments.join('/');
}

export interface MaterializeIndexNode {
  path: string;
  type: string;
  fileId?: string;
  size?: number;
  mtime?: number;
  ctime?: number;
  parts?: Array<{ msgId?: number; size?: number; encSize?: number }>;
}

export interface MaterializeIndexStore {
  get(indexPath: string): MaterializeIndexNode | null | undefined;
}

function buildTargetPlaceholderPayload(relPath: string, node: MaterializeIndexNode): Record<string, unknown> {
  const isDir = node.type === 'dir';
  const parts = Array.isArray(node.parts) ? node.parts : [];
  const size = isDir ? 0 : (Number(node.size) || parts.reduce((sum, part) => sum + (part.size || 0), 0));
  const encSize = isDir ? 0 : parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
  const firstPart = parts[0];
  const fileId = node.fileId || (firstPart?.msgId ? String(firstPart.msgId) : `/${relPath}`);
  const mtimeMs = Number(node.mtime) || 0;
  const creationTimeMs = Number(node.ctime ?? node.mtime) || 0;
  return {
    action: 'createPlaceholder',
    path: relPath,
    isDir,
    fileId,
    partIndex: 0,
    blockIndex: 0,
    size,
    encSize,
    chunkSize: size,
    mtimeMs,
    creationTimeMs,
  };
}

function defaultExistsAsync(targetPath: string): Promise<boolean> {
  return fsp.access(targetPath).then(() => true, () => false);
}

/**
 * Ensures parent directories and the target placeholder exist on disk before
 * `hydratePlaceholder` or `dehydratePlaceholder` runs on an unexpanded subfolder item.
 */
export async function ensurePlaceholderMaterialized(
  syncRootPath: string,
  rawRelPath: string,
  indexStore: MaterializeIndexStore | null | undefined,
  sendCommand: SidecarSender,
  existsAsync: (targetPath: string) => Promise<boolean> = defaultExistsAsync,
): Promise<void> {
  const relPath = normalizeRelPath(rawRelPath);
  if (!relPath) return;
  if (await existsAsync(path.join(syncRootPath, relPath))) return;

  const segments = relPath.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const segPath = segments.slice(0, i + 1).join('/');
    if (await existsAsync(path.join(syncRootPath, segPath))) continue;
    const dirNode = indexStore?.get(`/${segPath}`);
    await sendCommand({
      action: 'createPlaceholder',
      path: segPath,
      isDir: true,
      size: 0,
      encSize: 0,
      fileId: `/${segPath}`,
      partIndex: 0,
      blockIndex: 0,
      chunkSize: 0,
      mtimeMs: Number(dirNode?.mtime) || 0,
      creationTimeMs: Number(dirNode?.ctime ?? dirNode?.mtime) || 0,
    });
  }

  const targetNode = indexStore?.get(`/${relPath}`);
  if (!targetNode) return;
  await sendCommand(buildTargetPlaceholderPayload(relPath, targetNode));
}

export function buildRemoteEntriesFromIndex(
  indexStore: { allNodes(): Array<{ path: string; type: string; fileId?: string; size?: number; mtime?: number }> } | { nodes: Map<string, { path: string; type: string; fileId?: string; size?: number; mtime?: number }> } | null | undefined,
): RemoteEntry[] {
  if (!indexStore) return [];
  const entries: RemoteEntry[] = [];
  // ponytail: pre-privatization fakes expose {nodes: Map}; real IndexStore has allNodes().
  const nodes = typeof (indexStore as { allNodes?: unknown }).allNodes === 'function'
    ? (indexStore as { allNodes(): Array<{ path: string; type: string; fileId?: string; size?: number; mtime?: number }> }).allNodes()
    : [...(indexStore as { nodes: Map<string, { path: string; type: string; fileId?: string; size?: number; mtime?: number }> }).nodes.values()];
  for (const node of nodes) {
    const relPath = normalizeRelPath(node.path || '');
    if (!relPath) continue;
    entries.push({
      path: relPath,
      type: node.type === 'dir' ? 'dir' : 'file',
      id: node.fileId || node.path,
      size: Number(node.size) || 0,
      mtimeMs: Number(node.mtime) || 0,
    });
  }
  return entries;
}
