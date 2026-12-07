'use strict';
// Electron's process singleton lock must not live inside a Cloud Files root.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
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
  isCloudFilesPath?: (value: string) => boolean | null;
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

  const probePathSafety = options.isCloudFilesPath
    ? (value: string): 'cloud-files' | 'safe-local' | 'unknown' => {
      const result = options.isCloudFilesPath!(value);
      return result === true ? 'cloud-files' : result === false ? 'safe-local' : 'unknown';
    }
    : (value: string) => probeCloudFilesAncestor(value);
  const originalSafety = measureUserDataStep('cloud-files-check', originalPath, probePathSafety, options.onTiming);
  if (originalSafety === 'safe-local') return unchanged(originalPath);

  const tempFallback = path.join(os.tmpdir(), 'televault', 'profile');
  const preferredFallback = localAppData ? path.join(localAppData, 'televault', 'profile') : null;
  const preferredSafety = preferredFallback
    ? measureUserDataStep('cloud-files-fallback-check', preferredFallback, probePathSafety, options.onTiming)
    : 'unknown';
  const fallbackPath = preferredFallback && preferredSafety === 'safe-local' ? preferredFallback : tempFallback;
  if (fallbackPath === tempFallback
    && measureUserDataStep('cloud-files-temp-fallback-check', tempFallback, probePathSafety, options.onTiming) !== 'safe-local') {
    throw new Error('Nenhum perfil local comprovadamente seguro disponível fora de Cloud Files. O perfil original foi preservado.');
  }

  const ensureDirectory = options.ensureDirectory ?? createDirectory;
  measureUserDataStep('profile-directory-prepare', fallbackPath, ensureDirectory, options.onTiming);
  if (measureUserDataStep('cloud-files-created-fallback-check', fallbackPath, probePathSafety, options.onTiming) !== 'safe-local') {
    throw new Error('O perfil alternativo criado não foi comprovado como local e seguro. O perfil original foi preservado.');
  }
  options.app.setPath('userData', fallbackPath);

  return {
    originalPath,
    activePath: fallbackPath,
    redirected: true,
  };
}

export function probeProfileFileSafety(
  targetPath: string,
  timeoutMs = 1000,
  runSpawnSync: typeof spawnSync = spawnSync,
): 'safe-local' | 'cloud-files' | 'unknown' {
  if (process.platform !== 'win32') return 'safe-local';
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const fsutilPath = path.join(systemRoot, 'System32', 'fsutil.exe');
  let result: ReturnType<typeof spawnSync>;
  try {
    result = runSpawnSync(fsutilPath, ['reparsepoint', 'query', targetPath], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: Math.max(1, timeoutMs),
    });
  } catch {
    return 'unknown';
  }
  if (result.error) return 'unknown';
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const tag = output.match(/0x([0-9a-f]{8})/i)?.[1];
  if (result.status === 0) {
    if (!tag) return 'unknown';
    return isCloudFilesReparseTag(Number.parseInt(tag, 16)) ? 'cloud-files' : 'unknown';
  }
  // fsutil exit status is non-zero for ordinary files. Recognize only explicit
  // English not-a-reparse-point wording; localized/permission/timeout output fails closed.
  if (/not a reparse point|is not a reparse point/i.test(output) || /\b4390\b|0x1126/i.test(output)) return 'safe-local';
  return 'unknown';
}

export function isCloudFilesReparseTag(tag: number): boolean {
  const baseTag = (tag & ~CLOUD_FILES_TAG_VARIANT_MASK) >>> 0;
  return baseTag === CLOUD_FILES_TAG_BASE;
}

function unchanged(pathValue: string): ElectronUserDataResult {
  return { originalPath: pathValue, activePath: pathValue, redirected: false };
}

export interface CloudFilesPathProbeDeps {
  lstatSync?: typeof fs.lstatSync;
  probe?: (candidate: string) => 'safe-local' | 'cloud-files' | 'unknown';
}

/** Walks existing components without following symlinks; ENOENT on a not-yet-created leaf ascends safely. */
export function probeCloudFilesAncestor(targetPath: string, deps: CloudFilesPathProbeDeps = {}): 'safe-local' | 'cloud-files' | 'unknown' {
  const lstatSync = deps.lstatSync ?? fs.lstatSync;
  const probe = deps.probe ?? ((candidate: string) => probeProfileFileSafety(candidate, 1000));
  let candidate = path.resolve(targetPath);
  while (true) {
    let stat: fs.Stats;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const parent = path.dirname(candidate);
        if (parent === candidate) return 'safe-local';
        candidate = parent;
        continue;
      }
      return 'unknown';
    }
    if (stat.isSymbolicLink()) return 'unknown';
    const state = probe(candidate);
    if (state !== 'safe-local') return state;
    const parent = path.dirname(candidate);
    if (parent === candidate) return 'safe-local';
    candidate = parent;
  }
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
  if (result.error) return true;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.status !== 0) {
    return !(/not a reparse point|is not a reparse point/i.test(output) || /\b4390\b|0x1126/i.test(output));
  }
  const tagText = output.match(/0x([0-9a-f]{8})/i)?.[1];
  // Any reparse point or unparseable successful response is unsafe for recursive scanning.
  return tagText ? isCloudFilesReparseTag(Number.parseInt(tagText, 16)) : true;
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
