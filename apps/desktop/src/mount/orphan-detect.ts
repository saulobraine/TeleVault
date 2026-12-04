'use strict';
// Detects an orphaned dirty VFS cache that should be migrated after a mount.
import path = require('node:path');
import { snapshotVfsMetaMtimes } from './cache-migration';
import { hasDirtyMetaFile } from './vfs-cache';

export function detectOrphanMigrationTarget(
  vfsMetaDir: string,
  beforeSnap: Map<string, number> | null,
  migrating: boolean,
): string | null {
  if (migrating || !beforeSnap) return null;
  const afterSnap = snapshotVfsMetaMtimes(vfsMetaDir);
  if (afterSnap.size <= 1) return null;
  const activeDirName = findNewestCacheDir(beforeSnap, afterSnap);
  if (!activeDirName) return null;
  const hasOrphan = [...afterSnap.keys()].some(
    (name) => name !== activeDirName && hasDirtyMetaFile(path.join(vfsMetaDir, name)),
  );
  return hasOrphan ? activeDirName : null;
}

export function findNewestCacheDir(beforeSnap: Map<string, number>, afterSnap: Map<string, number>): string | null {
  let activeDirName: string | null = null;
  let latestMtime = -1;
  for (const [name, mtime] of afterSnap.entries()) {
    const prev = beforeSnap.get(name);
    if ((prev === undefined || mtime > prev) && mtime >= latestMtime) {
      activeDirName = name;
      latestMtime = mtime;
    }
  }
  return activeDirName;
}