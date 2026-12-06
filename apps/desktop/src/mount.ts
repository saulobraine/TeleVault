'use strict';
// Mounts the local WebDAV server as a Windows drive letter via rclone + WinFsp
// (primary mode) or native Windows WebClient via `net use` (fallback).
// On Linux, uses rclone + FUSE3.
export { isWinfspInstalled, isWinfspInstalled as winfspInstalled } from './mount/winfsp';
export { driveExists, listFreeLetters, listFreeLetters as freeLetters, clampTransfers, chooseFreeLetter } from './mount/drive-letters';
export { countVfsMetaDirtyAsync } from './mount/vfs-cache';
export { migrateOrphanVfsCaches } from './mount/cache-migration';
export { DriveMounter, DriveMounter as Mounter } from './mount/mounter';
export type { MounterOptions, MountOptions, RcloneArgsOptions, RcloneMountOptions, MountResult } from './mount/types';