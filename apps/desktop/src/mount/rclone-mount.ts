'use strict';
// Primary mount path: spawn rclone and wait for the drive, migrating orphans.
import fs = require('node:fs');
import path = require('node:path');
import { migrateOrphanVfsCaches, snapshotVfsMetaMtimes } from './cache-migration';
import { detectOrphanMigrationTarget } from './orphan-detect';
import { buildRcloneArgs } from './rclone-args';
import { spawnRcloneProcess } from './rclone-process';
import { stopProcess } from './win-process';
import { waitForMount } from './mount-wait';
import type { MounterHost, MountResult, RcloneMountOptions } from './types';

export async function mountRclone(host: MounterHost, opts: RcloneMountOptions): Promise<MountResult> {
  fs.mkdirSync(host.cacheDir, { recursive: true });
  const isLinux = process.platform !== 'win32';
  const mountPoint = isLinux ? opts.mountTarget : `${opts.mountTarget}`;
  host.log('Montando com rclone em', mountPoint);
  const vfsMetaDir = path.join(host.cacheDir, 'vfsMeta');
  const beforeSnap = host._migrating ? null : snapshotVfsMetaMtimes(vfsMetaDir);
  const state = spawnRcloneProcess(host, buildRcloneArgs(host.cacheDir, opts));
  const mounted = await waitForMount(state, opts.mountTarget, vfsMetaDir, opts.getLastActivity, host._migrating, host.log);
  if (mounted) return finalizeRcloneMount(host, opts, vfsMetaDir, beforeSnap);
  const p = host.proc;
  host.proc = null;
  await stopProcess(p);
  host.mode = null;
  host.letter = null;
  host.mountPath = null;
  throw new Error('Tempo esgotado esperando a unidade aparecer. ' + state.lastErr);
}

export async function finalizeRcloneMount(
  host: MounterHost,
  opts: RcloneMountOptions,
  vfsMetaDir: string,
  beforeSnap: Map<string, number> | null
): Promise<MountResult> {
  host.mode = 'rclone';
  const isLinux = process.platform !== 'win32';
  const mountPath = isLinux ? opts.mountTarget : `${opts.mountTarget}\\`;
  host.mountPath = mountPath;
  host.letter = isLinux ? (host.letter || 'T') : opts.mountTarget.replace(':', '');
  const activeDirName = detectOrphanMigrationTarget(vfsMetaDir, beforeSnap, host._migrating);
  if (!activeDirName) return { mode: 'rclone', letter: host.letter, mountPath };
  host._migrating = true;
  try {
    await host.unmount();
    const { movedFiles } = migrateOrphanVfsCaches(host.cacheDir, activeDirName, host.log);
    host.log(`Migração automática de cache VFS: ${movedFiles} arquivo(s) pendente(s) resgatado(s).`);
    return await mountRclone(host, opts);
  } finally {
    host._migrating = false;
  }
}