'use strict';
// Cross-profile global single-instance lock stored outside Electron's userData
// directory so profile redirects cannot allow two TeleVault instances at once.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface GlobalInstanceLockResult {
  readonly acquired: boolean;
  readonly release: () => void;
  readonly holderPid?: number;
}

export interface GlobalInstanceLockOptions {
  readonly lockPath?: string;
  readonly pid?: number;
  readonly isPidAlive?: (pid: number) => 'alive' | 'dead' | 'unknown';
  readonly registerExitHook?: boolean;
  readonly nowMs?: () => number;
}

interface LockPayload {
  readonly pid: number;
  readonly startedAt: string;
}

const MAX_ACQUIRE_ATTEMPTS = 2;
const STALE_CORRUPT_LOCK_MS = 5000;

export function resolveGlobalInstanceLockPath(
  platform: NodeJS.Platform = process.platform,
  localAppData: string | undefined = process.env.LOCALAPPDATA,
  tmpDir: string = os.tmpdir(),
): string {
  if (platform === 'win32') {
    const baseDir = localAppData && localAppData.trim().length > 0 ? localAppData : tmpDir;
    return path.join(baseDir, 'TeleVault', 'instance.lock');
  }
  return path.join(tmpDir, 'televault-instance.lock');
}

function defaultIsPidAlive(pid: number): 'alive' | 'dead' | 'unknown' {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function readLockHolderPid(lockPath: string): number | undefined {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readLockState(lockPath: string): { pid?: number; mtimeMs?: number; corrupt: boolean } {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, mtimeMs: stat.mtimeMs, corrupt: false };
    }
    return { mtimeMs: stat.mtimeMs, corrupt: true };
  } catch {
    try {
      const stat = fs.statSync(lockPath);
      return { mtimeMs: stat.mtimeMs, corrupt: true };
    } catch {
      return { corrupt: false };
    }
  }
}

function writeLockAtomically(lockPath: string, pid: number): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload: LockPayload = { pid, startedAt: new Date().toISOString() };
  fs.writeFileSync(lockPath, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
}

function removeStaleLock(lockPath: string, expectedPid: number): void {
  const currentPid = readLockHolderPid(lockPath);
  if (currentPid !== expectedPid) return;
  try { fs.unlinkSync(lockPath); } catch { /* already removed */ }
}

function removeCorruptStaleLock(lockPath: string, nowMs: number): boolean {
  const state = readLockState(lockPath);
  if (!state.corrupt || state.mtimeMs === undefined) return false;
  if (nowMs - state.mtimeMs <= STALE_CORRUPT_LOCK_MS) return false;
  try { fs.unlinkSync(lockPath); } catch { return false; }
  return true;
}

function createReleaser(lockPath: string, pid: number, registerExitHook: boolean): () => void {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (registerExitHook) process.removeListener('exit', release);
    removeStaleLock(lockPath, pid);
  };
  if (registerExitHook) process.once('exit', release);
  return release;
}

export function acquireGlobalInstanceLock(
  options: GlobalInstanceLockOptions = {},
): GlobalInstanceLockResult {
  const lockPath = options.lockPath ?? resolveGlobalInstanceLockPath();
  const pid = options.pid ?? process.pid;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const registerExitHook = options.registerExitHook ?? true;
  const nowMs = options.nowMs ?? Date.now;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      writeLockAtomically(lockPath, pid);
      return { acquired: true, release: createReleaser(lockPath, pid, registerExitHook) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        return { acquired: false, release: () => {} };
      }
      const state = readLockState(lockPath);
      if (state.pid === undefined) {
        if (removeCorruptStaleLock(lockPath, nowMs())) continue;
        return { acquired: false, release: () => {} };
      }
      if (isPidAlive(state.pid) === 'dead') {
        removeStaleLock(lockPath, state.pid);
        continue;
      }
      return { acquired: false, release: () => {}, holderPid: state.pid };
    }
  }
  return { acquired: false, release: () => {}, holderPid: readLockHolderPid(lockPath) };
}
