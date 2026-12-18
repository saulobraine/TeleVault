'use strict';
// Drive-letter mounter: picks rclone+WinFsp or the native WebClient fallback.
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import type { ChildProcess } from 'node:child_process';
import { isWinfspInstalled } from './winfsp';
import { driveExists, listFreeLetters } from './drive-letters';
import { runCommand, stopProcess } from './win-process';
import { releaseOrphanedMount } from './orphan-letter';
import { mountRclone } from './rclone-mount';
import { mountNetUse } from './netuse';
import { tryExtendDeadline } from './mount-wait';
import type {
  DeadlineExtension,
  MounterHost,
  MounterOptions,
  MountOptions,
  MountResult,
  RcloneMountOptions,
} from './types';

/** Inputs accepted by {@link DriveMounter._tryExtendDeadline}. */
export interface ExtendDeadlineInput {
  now: number;
  startedAt: number;
  alreadyExtended: boolean;
  loggedActivityExtend: boolean;
  vfsMetaDir: string;
  getLastActivity?: () => number;
}

export class DriveMounter implements MounterHost {
  rclonePath: string;
  cacheDir: string;
  log: (...args: unknown[]) => void;
  proc: ChildProcess | null;
  mode: 'rclone' | 'netuse' | null;
  letter: string | null;
  mountPath: string | null;
  onUnexpectedExit?: (code: number | null) => void;
  _migrating: boolean;

  constructor({ rclonePath, cacheDir, log, mountPath = null }: MounterOptions) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.mountPath = mountPath;
    this._migrating = false;
  }

  hasRclone(): boolean {
    if (fs.existsSync(this.rclonePath)) return true;
    if (process.platform !== 'win32') {
      const pathEnv = process.env.PATH || '';
      for (const dir of pathEnv.split(path.delimiter)) {
        if (!dir) continue;
        try {
          fs.accessSync(path.join(dir, 'rclone'), fs.constants.X_OK);
          return true;
        } catch {
          // Try next PATH entry
        }
      }
    }
    return false;
  }

  async hasRcloneAsync(): Promise<boolean> {
    try {
      await fs.promises.access(this.rclonePath);
      return true;
    } catch {
      // Not at bundled path
    }
    if (process.platform !== 'win32') {
      const { execFile } = require('node:child_process');
      const { promisify } = require('node:util');
      const execFileAsync = promisify(execFile);
      try {
        await execFileAsync('which', ['rclone']);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async mount({ letter, mountPath, port, token, label, cacheSizeGB, transfers, getLastActivity }: MountOptions): Promise<MountResult> {
    const isLinux = process.platform !== 'win32';
    const cleanLetter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';

    if (isLinux) {
      // On Linux, mountPath is required or derived from letter/volumeLabel
      const targetPath = mountPath || path.join(os.homedir(), label || 'TeleVault');
      this.mountPath = path.resolve(targetPath);
      this.letter = cleanLetter; // Keep letter for UI/state compatibility

      // Check if already mounted at this path
      if (await driveExists(this.mountPath)) {
        throw new Error(`O caminho ${this.mountPath} já está montado.`);
      }

      // Ensure mount directory exists
      fs.mkdirSync(this.mountPath, { recursive: true });

      // Use rclone mount on Linux
      const opts: RcloneMountOptions = {
        mountTarget: this.mountPath,
        port,
        token,
        label,
        cacheSizeGB,
        transfers: clampTransfers(transfers),
        getLastActivity,
      };
      return mountRclone(this, opts);
    }

    // Windows logic
    if (await driveExists(cleanLetter)) {
      // An abandoned rclone service can keep owning the letter with no volume
      // behind it. Free that; only a real filesystem makes this fatal.
      const released = await releaseOrphanedMount(cleanLetter, this.log);
      if (!released.released) {
        throw new Error(`A letra ${cleanLetter}: já está em uso (${released.reason}). Escolha outra.`);
      }
    }

    if (this.hasRclone() && isWinfspInstalled()) {
      const opts: RcloneMountOptions = {
        mountTarget: `${cleanLetter}:`,
        port,
        token,
        label,
        cacheSizeGB,
        transfers: clampTransfers(transfers),
        getLastActivity,
      };
      // mountRclone assigns letter/mountPath only after the drive is visible.
      return mountRclone(this, opts);
    }
    // net use is synchronous: it assigns mode/letter once the mount is confirmed.
    if (!isWinfspInstalled()) this.log('WinFsp não encontrado — usando modo nativo do Windows (limite de 50 MB por arquivo).');
    return mountNetUse(this, { letter: cleanLetter, port, token });
  }

  _tryExtendDeadline(input: ExtendDeadlineInput): DeadlineExtension | null {
    return tryExtendDeadline({ ...input, migrating: this._migrating, log: this.log });
  }

  async unmount(): Promise<void> {
    const isLinux = process.platform !== 'win32';
    const letter = this.letter;
    const mountPath = this.mountPath;

    if (this.mode === 'netuse' && letter) await runCommand('net', ['use', `${letter}:`, '/delete', '/y']);

    if (isLinux && mountPath) {
      // Try fusermount3, then fusermount, then umount
      const { execFile } = require('node:child_process');
      const { promisify } = require('node:util');
      const execFileAsync = promisify(execFile);
      for (const cmd of ['fusermount3', 'fusermount', 'umount']) {
        try {
          await execFileAsync(cmd, ['-u', mountPath]);
          break;
        } catch {
          // Try next command
        }
      }
    }

    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      await stopProcess(proc);
    }
    this.mode = null;
    this.letter = null;
    this.mountPath = null;
  }
}

function clampTransfers(val: unknown): number {
  if (val === undefined || val === null || val === '') return 4;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(10, n));
}