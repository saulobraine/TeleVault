'use strict';
// Rescues dirty rclone VFS caches from orphaned cache directories.
import fs = require('node:fs');
import path = require('node:path');
import { WEBDAV_CACHE_DIR_RE } from './constants';
import { hasDirtyMetaFile } from './vfs-cache';

function removeDirIfEmpty(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

function moveDirContentsNoOverwrite(srcDir: string, dstDir: string): number {
  if (!fs.existsSync(srcDir)) return 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let moved = 0;
  for (const ent of entries) {
    moved += moveEntryNoOverwrite(srcDir, dstDir, ent);
  }
  removeDirIfEmpty(srcDir);
  return moved;
}

function moveEntryNoOverwrite(srcDir: string, dstDir: string, ent: fs.Dirent): number {
  const srcPath = path.join(srcDir, ent.name);
  const dstPath = path.join(dstDir, ent.name);
  if (ent.isDirectory()) {
    const count = moveDirContentsNoOverwrite(srcPath, dstPath);
    removeDirIfEmpty(srcPath);
    return count;
  }
  if (!ent.isFile() || fs.existsSync(dstPath)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  fs.renameSync(srcPath, dstPath);
  return 1;
}

export function snapshotVfsMetaMtimes(vfsMetaDir: string): Map<string, number> {
  const map = new Map<string, number>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const ent of entries) {
    recordDirMtime(vfsMetaDir, ent, map);
  }
  return map;
}

function recordDirMtime(vfsMetaDir: string, ent: fs.Dirent, map: Map<string, number>): void {
  if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return;
  try {
    map.set(ent.name, fs.statSync(path.join(vfsMetaDir, ent.name)).mtimeMs);
  } catch {}
}

export interface MigrationResult {
  migratedDirs: string[];
  movedFiles: number;
}

export function migrateOrphanVfsCaches(
  cacheDir: string,
  activeDirName: string | null,
  log: (...args: unknown[]) => void,
): MigrationResult {
  const migratedDirs: string[] = [];
  let movedFiles = 0;
  if (!cacheDir || !activeDirName) return { migratedDirs, movedFiles };
  const vfsMetaDir = path.join(cacheDir, 'vfsMeta');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true });
  } catch {
    return { migratedDirs, movedFiles };
  }
  for (const ent of entries) {
    const moved = migrateSingleOrphanDir(cacheDir, vfsMetaDir, activeDirName, ent, log);
    if (!moved) continue;
    migratedDirs.push(ent.name);
    movedFiles += moved.count;
  }
  return { migratedDirs, movedFiles };
}

function migrateSingleOrphanDir(
  cacheDir: string,
  vfsMetaDir: string,
  activeDirName: string,
  ent: fs.Dirent,
  log: (...args: unknown[]) => void,
): { count: number } | null {
  if (!ent.isDirectory() || ent.name === activeDirName || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return null;
  const orphanMetaDir = path.join(vfsMetaDir, ent.name);
  if (!hasDirtyMetaFile(orphanMetaDir)) return null;
  const vfsDir = path.join(cacheDir, 'vfs');
  const movedVfs = moveDirContentsNoOverwrite(path.join(vfsDir, ent.name), path.join(vfsDir, activeDirName));
  const movedMeta = moveDirContentsNoOverwrite(orphanMetaDir, path.join(vfsMetaDir, activeDirName));
  const count = movedVfs + movedMeta;
  if (typeof log === 'function') log(`Cache VFS órfão ${ent.name} -> ${activeDirName}: ${count} arquivo(s) movido(s).`);
  return { count };
}