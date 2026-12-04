'use strict';
// Builds the rclone mount command line and its empty config file.
import fs = require('node:fs');
import path = require('node:path');
import brand = require('../brand');
import type { RcloneArgsOptions } from './types';

export function ensureEmptyConfig(cacheDir: string): string {
  const confPath = path.join(cacheDir, 'rclone-vazio.conf');
  if (!fs.existsSync(confPath)) fs.writeFileSync(confPath, '');
  return confPath;
}

export function buildRcloneArgs(cacheDir: string, { mountTarget, port, token, label, cacheSizeGB, transfers }: RcloneArgsOptions): string[] {
  const isLinux = process.platform !== 'win32';
  const args = [
    'mount', ':webdav:', mountTarget,
    `--webdav-url=http://127.0.0.1:${port}/`,
    `--webdav-bearer-token=${token}`,
    '--webdav-vendor=other',
    '--webdav-pacer-min-sleep=0',
    '--vfs-cache-mode=full',
    `--vfs-cache-max-size=${cacheSizeGB || 10}G`,
    '--vfs-cache-max-age=168h',
    '--vfs-write-back=3s',
    '--vfs-read-chunk-size=16M',
    '--vfs-read-chunk-size-limit=256M',
    '--vfs-fast-fingerprint',
    '--buffer-size=1M',
    '--dir-cache-time=10s',
    '--poll-interval=0',
    '--timeout=2h',
    '--contimeout=30s',
    '--low-level-retries=20',
    `--transfers=${transfers || 10}`,
    `--cache-dir=${cacheDir}`,
    `--volname=${label || brand.volumeLabel}`,
    '--log-level=NOTICE',
    '--no-checksum',
    `--config=${ensureEmptyConfig(cacheDir)}`,
  ];

  // FileSystemName is WinFsp-specific, omit on Linux
  if (!isLinux) {
    args.push('-o', `FileSystemName=${brand.fsName}`);
  }

  // On Linux, add FUSE-specific options for better compatibility
  if (isLinux) {
    args.push(
      '--fuse-flag=allow_other',
      '--fuse-flag=default_permissions',
      '--daemon', // Run in background on Linux
    );
  }

  return args;
}