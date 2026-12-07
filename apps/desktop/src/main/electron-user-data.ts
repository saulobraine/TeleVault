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
  onTiming?: (stage: string, event: 'start' | 'end' | 'error', durationMs: number, error?: unknown) => void;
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

  const isCloudFilesPath = options.isCloudFilesPath ?? ((value) => hasCloudFilesAncestor(value, options.onTiming));
  if (measureUserDataStep('cloud-files-check', originalPath, isCloudFilesPath, options.onTiming)) return unchanged(originalPath);

  const fallbackPath = path.join(localAppData, 'televault', 'profile');
  if (measureUserDataStep('cloud-files-fallback-check', fallbackPath, isCloudFilesPath, options.onTiming)) return unchanged(originalPath);

  const ensureDirectory = options.ensureDirectory ?? createDirectory;
  measureUserDataStep('profile-directory-prepare', fallbackPath, ensureDirectory, options.onTiming);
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

function hasCloudFilesAncestor(targetPath: string, onTiming?: ElectronUserDataOptions['onTiming']): boolean {
  const candidate = path.resolve(targetPath);
  if (hasCloudFilesReparsePoint(candidate, onTiming)) return true;
  const parent = path.dirname(candidate);
  if (parent === candidate) return false;
  return hasCloudFilesAncestor(parent, onTiming);
}

export function hasCloudFilesReparsePoint(
  targetPath: string,
  onTiming?: ElectronUserDataOptions['onTiming'],
  timeoutMs?: number,
): boolean {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const fsutilPath = path.join(systemRoot, 'System32', 'fsutil.exe');
  const startedAt = process.hrtime.bigint();
  reportTiming(onTiming, 'fsutil-reparsepoint-query', 'start', startedAt);
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(fsutilPath, ['reparsepoint', 'query', targetPath], {
      encoding: 'utf8',
      windowsHide: true,
      ...(timeoutMs === undefined ? {} : { timeout: Math.max(1, timeoutMs) }),
    });
  } catch (error) {
    reportTiming(onTiming, 'fsutil-reparsepoint-query', 'error', startedAt, error);
    throw error;
  }
  reportTiming(onTiming, 'fsutil-reparsepoint-query', result.error ? 'error' : 'end', startedAt, result.error);
  if (result.error || result.status !== 0) return false;

  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const tagText = output.match(/0x([0-9a-f]{8})/i)?.[1];
  if (!tagText) return false;
  return isCloudFilesReparseTag(Number.parseInt(tagText, 16));
}

function measureUserDataStep<T>(
  stage: string,
  value: string,
  work: (value: string) => T,
  onTiming?: ElectronUserDataOptions['onTiming'],
): T {
  const startedAt = process.hrtime.bigint();
  reportTiming(onTiming, stage, 'start', startedAt);
  try {
    const result = work(value);
    reportTiming(onTiming, stage, 'end', startedAt);
    return result;
  } catch (error) {
    reportTiming(onTiming, stage, 'error', startedAt, error);
    throw error;
  }
}

function reportTiming(
  onTiming: ElectronUserDataOptions['onTiming'],
  stage: string,
  event: 'start' | 'end' | 'error',
  startedAt: bigint,
  error?: unknown,
): void {
  try {
    onTiming?.(stage, event, event === 'start' ? 0 : Number(process.hrtime.bigint() - startedAt) / 1_000_000, error);
  } catch {
    // Timing observers are best-effort and must not affect profile setup.
  }
}

function createDirectory(directoryPath: string): void {
  fs.mkdirSync(directoryPath, { recursive: true });
}
