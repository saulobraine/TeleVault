'use strict';
// Runs one-shot commands and stops spawned processes (cross-platform).
import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export function runCommand(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
    resolve({ ok: !err, out: String(stdout) + String(stderr) });
  }));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;

  const exited = new Promise<void>((res) => {
    if (proc.exitCode !== null) { res(); return; }
    proc.once('exit', () => res());
  });

  const isWindows = process.platform === 'win32';

  if (isWindows) {
    await runCommand('taskkill', ['/PID', String(proc.pid), '/T']);
  } else {
    // Linux/POSIX: SIGTERM first
    try { proc.kill('SIGTERM'); } catch { }
  }

  if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;

  if (isWindows) {
    await runCommand('taskkill', ['/PID', String(proc.pid), '/T', '/F']);
  } else {
    // Linux/POSIX: SIGKILL as last resort
    try { proc.kill('SIGKILL'); } catch { }
  }

  await Promise.race([exited, sleep(3000)]);
}