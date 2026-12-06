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

async function terminateProcess(proc: ChildProcess, force: boolean): Promise<void> {
  if (process.platform === 'win32') {
    const args = force ? ['/PID', String(proc.pid), '/T', '/F'] : ['/PID', String(proc.pid), '/T'];
    await runCommand('taskkill', args);
    return;
  }
  try { proc.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { }
}

export async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;

  const exited = new Promise<void>((res) => {
    if (proc.exitCode !== null) { res(); return; }
    proc.once('exit', () => res());
  });

  await terminateProcess(proc, false);
  if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;

  await terminateProcess(proc, true);
  await Promise.race([exited, sleep(3000)]);
}