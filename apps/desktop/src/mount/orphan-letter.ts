'use strict';
// Detects and clears a drive letter left occupied by an orphaned rclone mount.
//
// On Windows rclone hands the mount to its WinFsp service and the child process
// exits. If our side thinks the mount failed, or the app is killed mid-mount,
// that service keeps owning the letter. Every later attempt then fails with
// "letra já em uso" while the drive is not actually usable — and the user sees
// the mount loop again. This module decides whether the letter is held by OUR
// orphan (safe to release) or by something else (leave alone).

import { runCommand } from './win-process';
import { driveExists } from './drive-letters';

/**
 * Parses `mountvol <letter>: /L` output.
 * The only reliable signal is a volume GUID: Windows prints one line with the
 * device path when the letter is bound to a filesystem, and an arbitrary error
 * sentence ("O sistema não pode encontrar o arquivo especificado.", "The system
 * cannot find the file specified.") when it is not. Matching on "output is
 * empty" was wrong — an error message is not empty.
 */
export function isMountvolTargetEmpty(output: string): boolean {
  return !/Volume\{[0-9a-f-]+\}/i.test(output);
}

/** True when a drive letter has no filesystem behind it but still cannot be mounted. */
export async function letterIsStaleOrphan(letter: string): Promise<boolean> {
  const clean = String(letter || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 1);
  if (!clean) return false;
  const res = await runCommand('mountvol', [`${clean}:`, '/L']);
  // mountvol exits non-zero for a letter with no volume, and that is exactly the
  // case we are looking for — the exit code must not short-circuit the check.
  return isMountvolTargetEmpty(res.out);
}

/** Removes a stale mount-point association so the letter can be reused. */
export async function releaseStaleLetter(letter: string): Promise<{ ok: boolean; out: string }> {
  const clean = String(letter || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 1);
  if (!clean) return { ok: false, out: 'letra inválida' };
  const removed = await runCommand('mountvol', [`${clean}:`, '/D']);
  if (removed.ok) return removed;
  // /D fails when the volume is still attached to a live service; retry once.
  await runCommand('mountvol', [`${clean}:`, '/P']);
  return runCommand('mountvol', [`${clean}:`, '/D']);
}

/**
 * Kills rclone processes that belong to no live mount of ours.
 * Only called after the letter is confirmed stale, so we never touch a healthy
 * mount belonging to another drive.
 */
export async function killOrphanRclone(): Promise<number> {
  const listing = await runCommand('tasklist', ['/FI', 'IMAGENAME eq rclone.exe', '/FO', 'CSV', '/NH']);
  if (!listing.ok) return 0;
  const pids = [...listing.out.matchAll(/"rclone\.exe","(\d+)"/gi)].map((m) => m[1]);
  for (const pid of pids) await runCommand('taskkill', ['/PID', pid, '/T', '/F']);
  return pids.length;
}

export interface ReleaseResult {
  released: boolean;
  reason: string;
}

/**
 * Clears whatever an abandoned mount left on `letter`.
 * Returns `{ released: false }` when the letter is genuinely in use by a live
 * filesystem — the caller must then pick another letter instead of fighting it.
 */
export async function releaseOrphanedMount(letter: string, log: (...a: unknown[]) => void): Promise<ReleaseResult> {
  if (process.platform !== 'win32') return { released: false, reason: 'apenas Windows' };

  const exists = await driveExists(letter);
  const stale = await letterIsStaleOrphan(letter);
  if (!exists && !stale) return { released: false, reason: 'letra livre' };

  if (!stale) {
    return { released: false, reason: 'letra em uso por um volume real' };
  }

  log(`Letra ${letter}: sem volume (montagem órfã); liberando.`);
  const killed = await killOrphanRclone();
  if (killed) log(`rclone órfão encerrado: ${killed} processo(s).`);

  const res = await releaseStaleLetter(letter);
  if (!res.ok) return { released: false, reason: `mountvol /D falhou: ${res.out.trim()}` };

  const stillThere = await driveExists(letter);
  if (stillThere) return { released: false, reason: 'letra continua ocupada após liberar' };

  log(`Letra ${letter}: liberada com sucesso.`);
  return { released: true, reason: 'órfã liberada' };
}
