'use strict';
// Filesystem adapter for the CfApi watcher bridge.
// The bridge wants stat/exists; production adds the "is a writer holding this
// file open" probe that makes requeue-on-partial-file work.

import * as fs from 'fs';

export interface WatchFsAdapter {
  stat(path: string): { isDirectory(): boolean; mtimeMs: number; size: number };
  exists(path: string): boolean;
  /** True when another process holds the file open for writing. */
  isOpenForWriting(path: string): boolean;
}

/**
 * A file being written by another process refuses an exclusive open on Windows.
 * Trying it is the cheapest reliable probe: success means nobody holds it.
 */
function isOpenForWriting(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r+');
    fs.closeSync(fd);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Missing/permission problems are not "being written" — let upload decide.
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
  }
}

export function createWatchFs(): WatchFsAdapter {
  return {
    stat: (filePath: string) => {
      const s = fs.statSync(filePath);
      return { isDirectory: () => s.isDirectory(), mtimeMs: s.mtimeMs, size: s.size };
    },
    exists: (filePath: string) => fs.existsSync(filePath),
    isOpenForWriting,
  };
}
