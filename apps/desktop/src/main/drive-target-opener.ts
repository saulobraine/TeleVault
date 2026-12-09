'use strict';
// Opens files/folders on the mounted drive using the correct path separator for the platform.

import { shell } from 'electron';
import * as path from 'path';
import { Engine } from '../engine';

/** Rejects absolute drive paths and any segment that escapes the mount root. */
function isSafeRelativePath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  return relPath.split(/[\\/]/).every((p) => p !== '..');
}

export class DriveTargetOpener {
  private readonly _engine: Engine;

  constructor(engine: Engine) {
    this._engine = engine;
  }

  async openDriveFile(relPath: string): Promise<{ ok: boolean; error?: string }> {
    const mountInfo = this._getMountInfo();
    if (!mountInfo) return { ok: false, error: 'Unidade não montada.' };
    if (!isSafeRelativePath(relPath)) return { ok: false, error: 'Caminho inválido.' };

    try {
      const fullPath = this._joinMountPath(mountInfo, relPath);
      await shell.openPath(fullPath);
      return { ok: true };
    } catch (err) {
      this._engine.log('openDriveFile: ' + (err instanceof Error ? err.message : String(err)));
      return { ok: false, error: 'Não foi possível abrir o arquivo.' };
    }
  }

  async openDriveFolder(relPath: string): Promise<{ ok: boolean; error?: string }> {
    const mountInfo = this._getMountInfo();
    if (!mountInfo) return { ok: false, error: 'Unidade não montada.' };
    if (!isSafeRelativePath(relPath)) return { ok: false, error: 'Caminho inválido.' };

    try {
      const fullPath = this._joinMountPath(mountInfo, relPath);
      shell.showItemInFolder(fullPath);
      return { ok: true };
    } catch (err) {
      this._engine.log('openDriveFolder: ' + (err instanceof Error ? err.message : String(err)));
      return { ok: false, error: 'Não foi possível mostrar a pasta.' };
    }
  }

  async openMountPoint(): Promise<{ ok: boolean; error?: string }> {
    const mountInfo = this._getMountInfo();
    if (!mountInfo) return { ok: false, error: 'Unidade não montada.' };

    try {
      const fullPath = this._joinMountPath(mountInfo, '');
      await shell.openPath(fullPath);
      return { ok: true };
    } catch (err) {
      this._engine.log('openMountPoint: ' + (err instanceof Error ? err.message : String(err)));
      return { ok: false, error: 'Não foi possível abrir a unidade.' };
    }
  }

  private _getMountInfo(): { letter: string; mode: string; mountPath: string } | null {
    const state = this._engine.state();
    const mounted = state.mounted as { letter?: unknown; mode?: unknown; mountPath?: unknown } | null | undefined;
    if (!mounted) return null;
    return {
      letter: String(mounted.letter ?? ''),
      mode: String(mounted.mode ?? ''),
      mountPath: String(mounted.mountPath ?? ''),
    };
  }

  private _joinMountPath(mountInfo: { letter: string; mode: string; mountPath: string }, relPath: string): string {
    if (mountInfo.mountPath && (mountInfo.mode === 'cfapi' || !mountInfo.letter)) {
      return path.win32.join(mountInfo.mountPath, relPath);
    }

    const letter = mountInfo.letter;
    if (!letter) throw new Error('Caminho de montagem indisponível.');

    // The base separator must match the joiner, otherwise posix.join produces
    // 'T:\/Pasta/...' on non-Windows hosts (e.g. the Linux CI runner).
    if (process.platform === 'win32') {
      return path.win32.join(`${letter}:\\`, relPath);
    }
    return path.posix.join(`${letter}:/`, relPath);
  }
}