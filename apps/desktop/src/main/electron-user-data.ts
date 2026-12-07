'use strict';
// Electron's process singleton lock must not live inside a Cloud Files root.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const CLOUD_FILES_TAG_BASE = 0x9000001a;
const CLOUD_FILES_TAG_VARIANT_MASK = 0x0000f000;

export interface ElectronUserDataApp {
  getPath(name: 'userData'): string;
  setPath(name: 'userData', value: string): void;
}

export interface ElectronUserDataOptions {
  app: ElectronUserDataApp;
  platform?: NodeJS.Platform;
  localAppData?: string;
  isCloudFilesPath?: (value: string) => boolean;
  ensureDirectory?: (value: string) => void;
}

export interface ElectronUserDataResult {
  originalPath: string;
  activePath: string;
  redirected: boolean;
}

/**
 * Keep Electron's profile (and singleton lock) out of Cloud Files directories.
 * The app's data in the old location is deliberately left untouched for recovery.
 */
export function configureElectronUserData(options: ElectronUserDataOptions): ElectronUserDataResult {
  const originalPath = options.app.getPath('userData');
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return unchanged(originalPath);

  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (!localAppData) return unchanged(originalPath);

  const isCloudFilesPath = options.isCloudFilesPath ?? hasCloudFilesAncestor;
  if (!isCloudFilesPath(originalPath)) return unchanged(originalPath);

  const fallbackPath = path.join(localAppData, 'televault', 'profile');
  if (isCloudFilesPath(fallbackPath)) return unchanged(originalPath);

  const ensureDirectory = options.ensureDirectory ?? createDirectory;
  ensureDirectory(fallbackPath);
  options.app.setPath('userData', fallbackPath);

  return {
    originalPath,
    activePath: fallbackPath,
    redirected: true,
  };
}

export function isCloudFilesReparseTag(tag: number): boolean {
  const baseTag = (tag & ~CLOUD_FILES_TAG_VARIANT_MASK) >>> 0;
  return baseTag === CLOUD_FILES_TAG_BASE;
}

function unchanged(pathValue: string): ElectronUserDataResult {
  return { originalPath: pathValue, activePath: pathValue, redirected: false };
}

function hasCloudFilesAncestor(targetPath: string): boolean {
  const candidate = path.resolve(targetPath);
  if (hasCloudFilesReparsePoint(candidate)) return true;
  const parent = path.dirname(candidate);
  if (parent === candidate) return false;
  return hasCloudFilesAncestor(parent);
}

export function hasCloudFilesReparsePoint(targetPath: string): boolean {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const fsutilPath = path.join(systemRoot, 'System32', 'fsutil.exe');
  const result = spawnSync(fsutilPath, ['reparsepoint', 'query', targetPath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return false;

  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const tagText = output.match(/0x([0-9a-f]{8})/i)?.[1];
  if (!tagText) return false;
  return isCloudFilesReparseTag(Number.parseInt(tagText, 16));
}

function createDirectory(directoryPath: string): void {
  fs.mkdirSync(directoryPath, { recursive: true });
}
