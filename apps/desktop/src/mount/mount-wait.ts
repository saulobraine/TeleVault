'use strict';
// Waits for the mounted drive to appear and extends the deadline while busy.
import {
  MOUNT_ACTIVITY_EXTEND_MS,
  MOUNT_ACTIVITY_WINDOW_MS,
  MOUNT_TIMEOUT_EMPTY_MS,
  MOUNT_TIMEOUT_MAX_MS,
  MOUNT_TIMEOUT_MS,
} from './constants';
import { driveExists } from './drive-letters';
import { hasVfsMetaEntries } from './vfs-cache';
import type { DeadlineExtension, RcloneState } from './types';

/** Inputs for a single deadline-extension decision. */
export interface ExtendDeadlineParams {
  now: number;
  startedAt: number;
  alreadyExtended: boolean;
  loggedActivityExtend: boolean;
  vfsMetaDir: string;
  getLastActivity?: () => number;
  migrating: boolean;
  log: (...args: unknown[]) => void;
}

export function tryExtendDeadline({
  now,
  startedAt,
  alreadyExtended,
  loggedActivityExtend,
  vfsMetaDir,
  getLastActivity,
  migrating,
  log,
}: ExtendDeadlineParams): DeadlineExtension | null {
  if (!alreadyExtended && (migrating || hasVfsMetaEntries(vfsMetaDir))) {
    log(`Cache VFS populado: estendendo timeout de montagem para ${MOUNT_TIMEOUT_MS / 1000}s.`);
    return { deadline: now + (MOUNT_TIMEOUT_MS - MOUNT_TIMEOUT_EMPTY_MS), byActivity: false };
  }
  const maxDeadline = startedAt + MOUNT_TIMEOUT_MAX_MS;
  if (now >= maxDeadline) return null;
  const lastActivity = typeof getLastActivity === 'function' ? Number(getLastActivity()) || 0 : 0;
  if (lastActivity > startedAt && (now - lastActivity) < MOUNT_ACTIVITY_WINDOW_MS) {
    if (!loggedActivityExtend) {
      log('Cache VFS em recarga ativa (atividade WebDAV detectada): aguardando rclone concluir a montagem.');
    }
    return { deadline: Math.min(maxDeadline, now + MOUNT_ACTIVITY_EXTEND_MS), byActivity: true };
  }
  return null;
}

export async function waitForMount(
  state: RcloneState,
  mountTarget: string,
  vfsMetaDir: string,
  getLastActivity: (() => number) | undefined,
  migrating: boolean,
  log: (...args: unknown[]) => void
): Promise<boolean> {
  const startedAt = Date.now();
  let deadline = startedAt + MOUNT_TIMEOUT_EMPTY_MS;
  let extendedForBacklog = false;
  let loggedActivityExtend = false;
  while (true) {
    if (state.exited) throw new Error('rclone não conseguiu montar: ' + state.lastErr);
    if (await driveExists(mountTarget)) return true;
    const now = Date.now();
    if (now >= deadline) {
      const next = tryExtendDeadline({
        now,
        startedAt,
        alreadyExtended: extendedForBacklog,
        loggedActivityExtend,
        vfsMetaDir,
        getLastActivity,
        migrating,
        log,
      });
      if (!next) return false;
      extendedForBacklog = true;
      if (next.byActivity) loggedActivityExtend = true;
      deadline = next.deadline;
    }
    await waitPollTick(state);
  }
}

export function waitPollTick(state: RcloneState): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { state.wakePoll = null; resolve(); }, 25);
    state.wakePoll = () => { clearTimeout(timer); resolve(); };
  });
}