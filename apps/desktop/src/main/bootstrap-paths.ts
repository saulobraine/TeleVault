'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as brand from '../brand';

/**
 * A SyncRoot must be a normal folder deep enough to be a real location. Drive
 * roots and system directories are rejected: registering one left the sync root
 * invisible to StorageProviderSyncRootManager.
 */
export function isValidSyncRoot(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  const candidate = path.resolve(raw.trim());
  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  // At least two levels below the drive: "C:\TeleVault" has 2 -> rejected.
  if (segments.length < 3) return false;
  if (/^[A-Za-z]:[\\/](Windows|Program Files( \(x86\))?|ProgramData)([\\/]|$)/i.test(candidate)) return false;
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  const appDataRoot = path.resolve(appData);
  if (candidate.toLowerCase() === appDataRoot.toLowerCase()) return false;
  const appFolder = path.join(appDataRoot, 'televault');
  if (candidate.toLowerCase() === appFolder.toLowerCase()) return false;
  return true;
}

/** Resolve bundled extraResources in packaged and portable Electron layouts. */
export function resolveRclonePath(
  baseDir: string,
  platform: NodeJS.Platform = process.platform,
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string {
  const binary = platform === 'win32' ? 'rclone.exe' : 'rclone';
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'vendor', binary) : null,
    path.join(baseDir, 'vendor', binary),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return 'rclone';
}

/**
 * Resolve the data directory. Portable builds keep data next to the executable;
 * installed builds use the `dados` subfolder that every released version has used,
 * so upgrading never orphans an existing session.
 */
export function resolveDataDir(
  userDataDir: string,
  portableDir: string | undefined = process.env.PORTABLE_EXECUTABLE_DIR,
  dataFolderName: string = brand.dataFolderName,
): string {
  if (portableDir) return path.join(portableDir, dataFolderName);
  return path.join(userDataDir, 'dados');
}

/** Resolve product icon in dev layout (`baseDir/assets`) or packaged `resourcesPath/assets`. */
export function resolveAppIconPath(
  baseDir: string,
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  platform: NodeJS.Platform = process.platform,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string {
  const fileName = platform === 'linux' ? 'icon.png' : 'icon.ico';
  const candidates = [
    path.join(baseDir, 'assets', fileName),
    resourcesPath ? path.join(resourcesPath, 'assets', fileName) : null,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, 'assets', 'icon.ico');
}
