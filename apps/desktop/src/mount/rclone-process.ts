'use strict';
// Spawns rclone and reacts to its stdout/stderr and exit.
import { spawn, type ChildProcess } from 'node:child_process';
import { registerChildProcess, unregisterChildProcess } from '../main/child-process-registry';
import type { MounterHost, RcloneState } from './types';

export function spawnRcloneProcess(host: MounterHost, args: string[]): RcloneState {
  const proc: ChildProcess = spawn(host.rclonePath, args, {
    detached: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  registerChildProcess(proc);
  host.proc = proc;
  const state: RcloneState = { proc, lastErr: '', exited: false, wakePoll: null };
  const onData = (chunk: Buffer): void => handleRcloneOutput(host, chunk, state);
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  proc.on('exit', (code) => handleRcloneExit(host, proc, code, state));
  return state;
}

const IGNORED_RCLONE_LINES_RE = /symlinks not supported without the --links flag:\s*\/$/i;

export function handleRcloneOutput(host: MounterHost, chunk: Buffer | string, state: RcloneState): void {
  for (const raw of chunk.toString().split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (IGNORED_RCLONE_LINES_RE.test(line)) continue;
    state.lastErr = line;
    host.log('[rclone]', line);
    if (state.wakePoll && line.includes('The service rclone has been started')) {
      const wake = state.wakePoll;
      state.wakePoll = null;
      wake();
    }
  }
}

export function handleRcloneExit(host: MounterHost, proc: ChildProcess, code: number | null, state: RcloneState): void {
  unregisterChildProcess(proc);
  state.exited = true;
  if (state.wakePoll) {
    const wake = state.wakePoll;
    state.wakePoll = null;
    wake();
  }
  host.log(`rclone saiu com código ${String(code)}${state.lastErr ? ` (${state.lastErr})` : ''}`);
  if (host.proc !== proc) return;
  host.proc = null;

  // On Windows rclone hands off to a service and this child exits 1 while the
  // mount is still coming up. Only a mount that was finalized can be "lost".
  const wasMounted = host.mode === 'rclone';
  host.mode = null;
  if (!wasMounted) return;
  host.letter = null;
  if (host.onUnexpectedExit) host.onUnexpectedExit(code);
}