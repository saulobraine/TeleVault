'use strict';
// Lightweight registry of long-lived child processes so the parent tears down
// the full child process tree on exit instead of leaving orphan sidecars.

import { spawnSync } from 'node:child_process';

export interface RegisteredChildProcess {
  readonly pid?: number;
  readonly exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): unknown;
  once?(event: 'exit', listener: () => void): unknown;
  removeListener?(event: 'exit', listener: () => void): unknown;
}

export interface ChildProcessRegistryDeps {
  readonly platform?: NodeJS.Platform;
  readonly spawnSyncImpl?: typeof spawnSync;
}

const registeredChildren = new Set<RegisteredChildProcess>();
const exitCleanups = new WeakMap<RegisteredChildProcess, () => void>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    killAllRegisteredChildrenSync();
  });
}

function isProcessAlive(proc: RegisteredChildProcess): boolean {
  if (proc.exitCode !== undefined && proc.exitCode !== null) return false;
  return typeof proc.pid === 'number' && Number.isFinite(proc.pid) && Number.isInteger(proc.pid) && proc.pid > 0;
}

function taskkillTreeSync(pid: number, spawnSyncImpl: typeof spawnSync): void {
  try {
    spawnSyncImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000,
    });
  } catch {
    // Process may already have exited between kill() and taskkill.
  }
}

export function killChildProcessSync(
  proc: RegisteredChildProcess,
  deps: ChildProcessRegistryDeps = {},
): void {
  if (!isProcessAlive(proc)) return;
  const platform = deps.platform ?? process.platform;
  const spawnSyncImpl = deps.spawnSyncImpl ?? spawnSync;
  if (platform === 'win32') {
    try { proc.kill(); } catch { /* fall through to taskkill */ }
    taskkillTreeSync(proc.pid as number, spawnSyncImpl);
    return;
  }
  try { proc.kill('SIGKILL'); } catch { /* already gone */ }
}

export function registerChildProcess(proc: RegisteredChildProcess | null | undefined): void {
  if (!proc || registeredChildren.has(proc)) return;
  ensureExitHook();
  registeredChildren.add(proc);
  if (typeof proc.once !== 'function') return;
  const cleanup = (): void => { unregisterChildProcess(proc); };
  exitCleanups.set(proc, cleanup);
  proc.once('exit', cleanup);
}

export function unregisterChildProcess(proc: RegisteredChildProcess | null | undefined): void {
  if (!proc) return;
  registeredChildren.delete(proc);
  const cleanup = exitCleanups.get(proc);
  if (!cleanup) return;
  exitCleanups.delete(proc);
  proc.removeListener?.('exit', cleanup);
}

export function killAllRegisteredChildrenSync(deps: ChildProcessRegistryDeps = {}): void {
  const snapshot = [...registeredChildren];
  registeredChildren.clear();
  for (const proc of snapshot) {
    exitCleanups.delete(proc);
    killChildProcessSync(proc, deps);
  }
}

export function getRegisteredChildCount(): number {
  return registeredChildren.size;
}
