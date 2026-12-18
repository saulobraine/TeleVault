'use strict';
// Async counting of dirty files inside rclone's VFS metadata cache.
import fs = require('node:fs');
import path = require('node:path');
import { DIRTY_META_RE, WEBDAV_CACHE_DIR_RE } from './constants';

export function hasDirtyMetaFile(dirPath: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of entries) {
    if (isEntryDirty(dirPath, ent)) return true;
  }
  return false;
}

function isEntryDirty(dirPath: string, ent: fs.Dirent): boolean {
  const full = path.join(dirPath, ent.name);
  if (ent.isDirectory()) return hasDirtyMetaFile(full);
  if (!ent.isFile()) return false;
  try {
    const data: unknown = JSON.parse(fs.readFileSync(full, 'utf8'));
    return !!(data && (data as { Dirty?: unknown }).Dirty === true);
  } catch {
    return false;
  }
}

export function hasVfsMetaEntries(vfsMetaDir: string): boolean {
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(vfsMetaDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of dirs) {
    if (hasNonEmptyCacheDir(vfsMetaDir, ent)) return true;
  }
  return false;
}

export async function hasDirtyMetaFileAsync(dirPath: string): Promise<boolean> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % 50 === 0) await new Promise<void>((r) => setImmediate(r));
    const ent = entries[i];
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (await hasDirtyMetaFileAsync(full)) return true;
    } else if (ent.isFile()) {
      try {
        const data: unknown = JSON.parse(await fs.promises.readFile(full, 'utf8'));
        if (data && (data as { Dirty?: unknown }).Dirty === true) return true;
      } catch {
        // Ignore unreadable/corrupt meta file
      }
    }
  }
  return false;
}

export async function hasVfsMetaEntriesAsync(vfsMetaDir: string): Promise<boolean> {
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(vfsMetaDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of dirs) {
    if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) continue;
    try {
      const files = await fs.promises.readdir(path.join(vfsMetaDir, ent.name));
      if (files.length > 0) return true;
    } catch {
      // Ignore unreadable dir
    }
  }
  return false;
}

function hasNonEmptyCacheDir(vfsMetaDir: string, ent: fs.Dirent): boolean {
  if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return false;
  try {
    return fs.readdirSync(path.join(vfsMetaDir, ent.name)).length > 0;
  } catch {
    return false;
  }
}

async function readDirtyFlagAsync(filePath: string): Promise<number> {
  try {
    const txt = await fs.promises.readFile(filePath, 'utf8');
    return DIRTY_META_RE.test(txt) ? 1 : 0;
  } catch {
    return 0;
  }
}

async function countDirtyBatchAsync(files: string[]): Promise<number> {
  const counts = await Promise.all(files.map(readDirtyFlagAsync));
  let total = 0;
  for (const c of counts) total += c;
  return total;
}

async function collectTopCacheDirs(vfsMetaDir: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(vfsMetaDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const ent of entries) {
    if (ent.isDirectory() && WEBDAV_CACHE_DIR_RE.test(ent.name)) {
      dirs.push(path.join(vfsMetaDir, ent.name));
    }
  }
  return dirs;
}

export interface CountDirtyOptions {
  concurrency?: number;
  isCancelled?: () => boolean;
}

export async function countVfsMetaDirtyAsync(
  vfsMetaDir: string,
  { concurrency = 12, isCancelled }: CountDirtyOptions = {},
): Promise<number> {
  const stack = await collectTopCacheDirs(vfsMetaDir);
  let dirty = 0;
  const files: string[] = [];
  while (stack.length > 0) {
    if (isCancelled && isCancelled()) return dirty;
    const dir = stack.pop();
    if (dir === undefined) break;
    await enqueueDirEntries(dir, stack, files);
    dirty += await flushDirtyBatches(files, concurrency, false, isCancelled);
  }
  dirty += await flushDirtyBatches(files, concurrency, true, isCancelled);
  return dirty;
}

async function enqueueDirEntries(dir: string, stack: string[], files: string[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { stack.push(full); continue; }
    if (ent.isFile()) files.push(full);
  }
}

async function flushDirtyBatches(
  files: string[],
  concurrency: number,
  drainAll: boolean,
  isCancelled?: () => boolean,
): Promise<number> {
  let dirty = 0;
  const threshold = drainAll ? 1 : concurrency;
  while (files.length >= threshold) {
    if (isCancelled && isCancelled()) return dirty;
    const batch = files.splice(0, concurrency);
    dirty += await countDirtyBatchAsync(batch);
  }
  return dirty;
}