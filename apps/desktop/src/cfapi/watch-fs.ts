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
 * Codes that mean "a writer holds this file". Deliberately narrow: on Windows a
 * dehydrated Cloud Files placeholder refuses access with EPERM/EACCES, so those
 * codes must NOT count as a writer or every online-only file defers forever.
 * EBUSY is the sharing/lock violation a real writer produces.
 */
const WRITER_CODES = new Set(['EBUSY', 'ETXTBSY']);

/**
 * True when another process holds the file open for writing.
 *
 * The probe reads, never writes. Opening with `r+` requested write access, and on
 * a dehydrated placeholder Windows answered EPERM/EACCES — read here as "a writer
 * is active", so every online-only file was deferred forever and re-fed to the
 * dirty drainer. Reading is allowed on a placeholder; a real writer still yields
 * a sharing violation (EBUSY).
 *
 * Trade-off, stated plainly: a writer that opens without read/write sharing and
 * surfaces EACCES is no longer treated as a writer. That is the safe direction —
 * the upload path re-checks the file and CAS-refuses a stale version, while the
 * opposite mistake (deferring 486 untouched files) is unrecoverable.
 */
function isOpenForWriting(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    fs.closeSync(fd);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    return WRITER_CODES.has(code);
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
