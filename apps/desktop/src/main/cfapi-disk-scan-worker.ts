'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isExcludedPath } from '../cfapi/sync-exclude';
import { hasCloudFilesReparsePoint } from './electron-user-data';

export interface RawDiskEntry {
  path: string;
  type: 'dir' | 'file';
  size: number;
  mtimeMs: number;
  cloudFilesReparsePoint?: boolean;
}

export interface DiskScanFsOps {
  readdirSync: (dir: string, opts: { withFileTypes: true }) => fs.Dirent[];
  statSync: (targetPath: string) => fs.Stats;
  isReparseDir?: (targetPath: string, item: fs.Dirent) => boolean;
  isCloudFilesDir?: (targetPath: string, item: fs.Dirent) => boolean;
}

function defaultIsReparseDir(_targetPath: string, item: fs.Dirent): boolean {
  return typeof item.isSymbolicLink === 'function' && item.isSymbolicLink();
}

function defaultIsCloudFilesDir(targetPath: string): boolean {
  // The worker must remain cancellable if fsutil stalls; startup profile detection
  // uses the unbounded default and keeps its existing fail-safe behavior.
  return process.platform === 'win32' && hasCloudFilesReparsePoint(targetPath, undefined, 1000);
}

/**
 * Walks `syncRootPath` synchronously inside a worker thread, catching per-directory
 * and per-entry errors (e.g. `UNKNOWN` on Cloud Files placeholders) and skipping
 * recursion into dehydrated/offline ReparsePoint directories.
 */
export function walkDiskRawEntries(
  syncRootPath: string,
  fsOps: DiskScanFsOps = {
    readdirSync: (dir, opts) => fs.readdirSync(dir, opts),
    statSync: (targetPath) => fs.statSync(targetPath),
    isReparseDir: defaultIsReparseDir,
  },
): RawDiskEntry[] {
  const isReparseDir = fsOps.isReparseDir ?? defaultIsReparseDir;
  const isCloudFilesDir = fsOps.isCloudFilesDir ?? ((targetPath: string) => defaultIsCloudFilesDir(targetPath));
  const entries: RawDiskEntry[] = [];
  const walk = (dir: string): void => {
    let items: fs.Dirent[];
    try {
      items = fsOps.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      const relPath = path.relative(syncRootPath, full).replace(/\\/g, '/');
      if (isExcludedPath(relPath)) continue;
      if (item.isDirectory()) {
        if (item.isSymbolicLink?.()) continue;
        const cloudFilesReparsePoint = isCloudFilesDir(full, item) || isReparseDir(full, item);
        entries.push({ path: relPath, type: 'dir', size: 0, mtimeMs: 0, cloudFilesReparsePoint });
        // Do not walk a Cloud Files directory on the worker: it may be dehydrated.
        // Main-process async discovery checks directory metadata before enumerating
        // names. It never requests CfHydratePlaceholder or reads file contents.
        if (!cloudFilesReparsePoint) walk(full);
        continue;
      }
      try {
        const stat = fsOps.statSync(full);
        entries.push({ path: relPath, type: 'file', size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        continue;
      }
    }
  };
  walk(syncRootPath);
  return entries;
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  try {
    const syncRootPath = String((workerData as { syncRootPath?: unknown } | null)?.syncRootPath || '');
    const entries = syncRootPath ? walkDiskRawEntries(syncRootPath) : [];
    port.postMessage({ ok: true, entries });
  } catch (err) {
    port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
