'use strict';
// Windows drive-letter probing, free-letter listing and transfer clamping.
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');

// Never use fs.*Sync on mounted drive letters: this process serves those files,
// so a synchronous call deadlocks the event loop.
export function driveExists(target: string): Promise<boolean> {
  const isLinux = process.platform !== 'win32';

  if (isLinux) {
    // On Linux, check if target is a mount point by reading /proc/mounts
    return new Promise((resolve) => {
      const checkMount = (): void => {
        try {
          const mounts = fs.readFileSync('/proc/mounts', 'utf8');
          const lines = mounts.split('\n');
          const targetStat = fs.statSync(target);
          for (const line of lines) {
            const parts = line.split(' ');
            if (parts.length >= 2) {
              const mountPoint = parts[1];
              try {
                const mountStat = fs.statSync(mountPoint);
                if (mountStat.dev === targetStat.dev && mountStat.ino === targetStat.ino) {
                  resolve(true);
                  return;
                }
              } catch {
                // Ignore stat errors
              }
            }
          }
          resolve(false);
        } catch {
          resolve(false);
        }
      };

      // Run with a timeout to avoid blocking
      const timer = setTimeout(() => resolve(false), 3000);
      try {
        checkMount();
      } finally {
        clearTimeout(timer);
      }
    });
  }

  // Windows: check drive letter
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 3000);
    fs.promises.access(`${target}:\\`).then(
      () => finish(true),
      (err: NodeJS.ErrnoException) => finish(err.code !== 'ENOENT'),
    );
  });
}

export async function listFreeLetters(skipLetter?: string): Promise<string[]> {
  const isLinux = process.platform !== 'win32';
  if (isLinux) {
    return [];
  }

  const letters: string[] = [];
  for (let code = 68; code <= 90; code++) {
    letters.push(String.fromCharCode(code));
  }
  const used = await Promise.all(letters.map((L) => (L === skipLetter ? true : driveExists(L))));
  return letters.filter((_, idx) => !used[idx]);
}

export function clampTransfers(val: unknown): number {
  if (val === undefined || val === null || val === '') return 4;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(10, n));
}