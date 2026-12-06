'use strict';
// Windows drive-letter probing, free-letter listing and transfer clamping.
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');

// Never use fs.*Sync on mounted drive letters: this process serves those files,
// so a synchronous call deadlocks the event loop.
/**
 * Normalizes whatever the caller has into a probeable root path.
 * Callers pass "T", "T:" or an absolute mount path, and the old code appended
 * ":\" unconditionally — so "T:" became "T::\", a path Windows never resolves
 * and the mount wait loop spun until timeout.
 */
export function driveRootPath(target: string): string {
  const raw = String(target || '').trim();
  if (!raw) return '';
  // Already a root or absolute path ("T:\", "C:\Users", "\\server\share").
  if (raw.length >= 2 && raw[1] === ':') {
    return raw.length === 2 ? `${raw}\\` : raw;
  }
  // A bare letter.
  if (/^[A-Za-z]$/.test(raw)) return `${raw.toUpperCase()}:\\`;
  return raw;
}

export function driveExists(target: string): Promise<boolean> {
  const isLinux = process.platform !== 'win32';
  const probePath = isLinux ? String(target || '') : driveRootPath(String(target || ''));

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
    fs.promises.access(probePath).then(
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

/**
 * Chooses the mount letter. Pure so the preference order is testable:
 * saved letter -> product default -> any free letter -> null.
 * A busy saved letter must never block startup.
 */
export function chooseFreeLetter(
  candidates: string[],
  isBusy: (letter: string) => boolean,
  freeLetters: string[],
): string | null {
  for (const candidate of candidates) {
    if (candidate && !isBusy(candidate)) return candidate;
  }
  return freeLetters.length ? freeLetters[freeLetters.length - 1] : null;
}
