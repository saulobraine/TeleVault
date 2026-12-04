'use strict';
// Shared mount types.
import type { ChildProcess } from 'node:child_process';

/** Constructor options for {@link DriveMounter}. */
export interface MounterOptions {
  rclonePath: string;
  cacheDir: string;
  log?: (...args: unknown[]) => void;
  /** Explicit mount path (Linux). If not provided, derived from letter/volumeLabel. */
  mountPath?: string | null;
}

/** Options accepted by mount(). */
export interface MountOptions {
  letter?: string;
  /** Explicit mount path (Linux). On Windows this is derived from letter. */
  mountPath?: string | null;
  port: number;
  token?: string;
  label?: string;
  cacheSizeGB?: number;
  transfers?: number;
  getLastActivity?: () => number;
}

/** Args needed to build the rclone command line. */
export interface RcloneArgsOptions {
  /** Drive letter (Windows) or mount path (Linux). */
  mountTarget: string;
  port: number;
  token?: string;
  label?: string;
  cacheSizeGB?: number;
  transfers?: number;
}

/** rclone mount options plus activity callback. */
export interface RcloneMountOptions extends RcloneArgsOptions {
  getLastActivity?: () => number;
}

/** Result of a successful mount. */
export interface MountResult {
  mode: 'rclone' | 'netuse';
  letter: string;
  /** Absolute path where the drive is mounted (Linux). On Windows this is `${letter}:\\`. */
  mountPath: string;
}

/** Live state of a spawned rclone process. */
export interface RcloneState {
  proc: ChildProcess;
  lastErr: string;
  exited: boolean;
  wakePoll: (() => void) | null;
}

/** Deadline-extension decision. */
export interface DeadlineExtension {
  deadline: number;
  byActivity: boolean;
}

/** Mutable mount surface the helpers operate on (implemented by {@link DriveMounter}). */
export interface MounterHost {
  rclonePath: string;
  cacheDir: string;
  log: (...args: unknown[]) => void;
  proc: ChildProcess | null;
  mode: 'rclone' | 'netuse' | null;
  letter: string | null;
  /** Absolute mount path (Linux) or null (Windows). */
  mountPath: string | null;
  onUnexpectedExit?: (code: number | null) => void;
  _migrating: boolean;
  unmount(): Promise<void>;
}