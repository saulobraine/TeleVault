'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isExcludedPath } from '../cfapi/sync-exclude';

export interface RawDiskEntry {
  path: string;
  type: 'dir' | 'file';
  size: number;
  mtimeMs: number;
}

export interface DiskScanFsOps {
  readdirSync: (dir: string, opts: { withFileTypes: true }) => fs.Dirent[];
  statSync: (targetPath: string) => fs.Stats;
}

/**
 * Walks `syncRootPath` synchronously inside a worker thread, catching per-directory
 * and per-entry errors (e.g. `UNKNOWN` on Cloud Files placeholders) so a single
 * unreadable entry never aborts boot discovery.
 */
export function walkDiskRawEntries(
  syncRootPath: string,
  fsOps: DiskScanFsOps = {
    readdirSync: (dir, opts) => fs.readdirSync(dir, opts),
    statSync: (targetPath) => fs.statSync(targetPath),
  },
): RawDiskEntry[] {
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
        entries.push({ path: relPath, type: 'dir', size: 0, mtimeMs: 0 });
        walk(full);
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
