'use strict';
// Electron's process singleton lock must not live inside a Cloud Files root.

import { spawn, spawnSync } from 'node:child_process';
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
  /** Other canonical profile-data paths that must also be proven outside Cloud Files. */
  additionalSourcePaths?: readonly string[];
  isCloudFilesPath?: (value: string) => boolean | null;
  isCloudFilesPathAsync?: (value: string) => Promise<boolean | null>;
  ensureDirectory?: (value: string) => void;
  ensureDirectoryAsync?: (value: string) => Promise<void>;
  onTiming?: (stage: string, event: 'start' | 'end' | 'error', durationMs: number, error?: unknown) => void;
}

export interface ElectronUserDataResult {
  originalPath: string;
  activePath: string;
  redirected: boolean;
}

export interface ElectronUserDataAsyncResult extends ElectronUserDataResult {
  /** Tri-state path-tree results for redacted startup diagnostics; no path values are included. */
  sourceSafety: 'safe-local' | 'cloud-files' | 'unknown';
  additionalSourceSafety: readonly ('safe-local' | 'cloud-files' | 'unknown')[];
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
  const additionalSafety = (options.additionalSourcePaths || []).map((candidate) =>
    measureUserDataStep('cloud-files-data-path-check', candidate, probePathSafety, options.onTiming));
  if (combineProfileSafety([originalSafety, ...additionalSafety]) === 'safe-local') return unchanged(originalPath);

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

/** Async startup variant: fsutil and filesystem probes never block Electron's main thread. */
export async function configureElectronUserDataAsync(options: ElectronUserDataOptions): Promise<ElectronUserDataAsyncResult> {
  const originalPath = options.app.getPath('userData');
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { ...unchanged(originalPath), sourceSafety: 'safe-local', additionalSourceSafety: [] };

  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  const probePathSafety = options.isCloudFilesPathAsync
    ? async (value: string): Promise<'cloud-files' | 'safe-local' | 'unknown'> => {
      const result = await options.isCloudFilesPathAsync!(value);
      return result === true ? 'cloud-files' : result === false ? 'safe-local' : 'unknown';
    }
    : options.isCloudFilesPath
      ? async (value: string): Promise<'cloud-files' | 'safe-local' | 'unknown'> => {
        const result = options.isCloudFilesPath!(value);
        return result === true ? 'cloud-files' : result === false ? 'safe-local' : 'unknown';
      }
      : (value: string) => probeCloudFilesAncestorAsync(value);

  const originalSafety = await measureUserDataStepAsync('cloud-files-check', originalPath, probePathSafety, options.onTiming);
  const additionalSafety = await Promise.all((options.additionalSourcePaths || []).map((candidate) =>
    measureUserDataStepAsync('cloud-files-data-path-check', candidate, probePathSafety, options.onTiming)));
  if (combineProfileSafety([originalSafety, ...additionalSafety]) === 'safe-local') {
    return { ...unchanged(originalPath), sourceSafety: originalSafety, additionalSourceSafety: additionalSafety };
  }

  const tempFallback = path.join(os.tmpdir(), 'televault', 'profile');
  const preferredFallback = localAppData ? path.join(localAppData, 'televault', 'profile') : null;
  const preferredSafety = preferredFallback
    ? await measureUserDataStepAsync('cloud-files-fallback-check', preferredFallback, probePathSafety, options.onTiming)
    : 'unknown';
  const fallbackPath = preferredFallback && preferredSafety === 'safe-local' ? preferredFallback : tempFallback;
  if (fallbackPath === tempFallback
    && await measureUserDataStepAsync('cloud-files-temp-fallback-check', tempFallback, probePathSafety, options.onTiming) !== 'safe-local') {
    throw new Error('Nenhum perfil local comprovadamente seguro disponível fora de Cloud Files. O perfil original foi preservado.');
  }

  await measureUserDataStepAsync('profile-directory-prepare', fallbackPath, async (value) => {
    if (options.ensureDirectoryAsync) await options.ensureDirectoryAsync(value);
    else if (options.ensureDirectory) options.ensureDirectory(value);
    else await fs.promises.mkdir(value, { recursive: true });
  }, options.onTiming);
  if (await measureUserDataStepAsync('cloud-files-created-fallback-check', fallbackPath, probePathSafety, options.onTiming) !== 'safe-local') {
    throw new Error('O perfil alternativo criado não foi comprovado como local e seguro. O perfil original foi preservado.');
  }
  options.app.setPath('userData', fallbackPath);
  return {
    originalPath,
    activePath: fallbackPath,
    redirected: true,
    sourceSafety: originalSafety,
    additionalSourceSafety: additionalSafety,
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

export interface ProfileSafetyCommandResult {
  readonly status: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
}

export type ProfileSafetyCommandRunner = (
  executable: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ProfileSafetyCommandResult>;

const MAX_FSUTIL_OUTPUT_CHARS = 16 * 1024;

function appendBounded(current: string, chunk: Buffer | string): string {
  const room = MAX_FSUTIL_OUTPUT_CHARS - current.length;
  return room <= 0 ? current : current + chunk.toString().slice(0, room);
}

const runProfileSafetyCommand: ProfileSafetyCommandRunner = (executable, args, timeoutMs) => new Promise((resolve) => {
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const childFinish = (result: ProfileSafetyCommandResult): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolve({ ...result, stdout, stderr });
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(executable, [...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    childFinish({ status: null });
    return;
  }
  child.stdout?.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
  child.once('error', () => childFinish({ status: null }));
  child.once('close', (code) => childFinish({ status: typeof code === 'number' ? code : null }));
  timer = setTimeout(() => {
    try { child.kill(); } catch { /* timeout remains unknown */ }
    childFinish({ status: null, timedOut: true });
  }, Math.max(1, timeoutMs));
});

/**
 * Asynchronous tri-state probe for main-process startup/recovery; never
 * blocks the event loop.
 *
 * Timeout budget (SafeProfile fix, 2026-12-10 diagnostic): the default was
 * 250ms, which a cold `fsutil.exe` spawn under load routinely exceeds — the
 * probe then returned 'unknown' for plainly-local paths and
 * configureElectronUserDataAsync refused EVERY fallback (diagnostic 70924:
 * cloud-files-check 572ms, temp-fallback-check 929ms, then
 * SafeProfileUnavailable on a purely local profile). The default is now
 * 2000ms, matching probeCliRootSafety's long budget. Trade-off: worst case
 * adds up to ~1.75s per DISTINCT probed ancestor on a truly hung fsutil,
 * paid once at startup (checks run in parallel per path), versus a false
 * 'unknown' that blocks launch entirely. Retry-on-timeout was rejected:
 * 3x250ms still loses to a >750ms cold spawn and triples the failure
 * latency without fixing the root budget.
 */
export async function probeProfileFileSafetyAsync(
  targetPath: string,
  timeoutMs = 2000,
  runCommand: ProfileSafetyCommandRunner = runProfileSafetyCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<'safe-local' | 'cloud-files' | 'unknown'> {
  if (platform !== 'win32') return 'safe-local';
  const fsutilPath = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'fsutil.exe');
  let result: ProfileSafetyCommandResult;
  try {
    result = await runCommand(fsutilPath, ['reparsepoint', 'query', targetPath], Math.max(1, timeoutMs));
  } catch {
    return 'unknown';
  }
  if (result.timedOut || result.status === null) return 'unknown';
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const tag = output.match(/0x([0-9a-f]{8})/i)?.[1];
  if (result.status === 0) {
    if (!tag) return 'unknown';
    return isCloudFilesReparseTag(Number.parseInt(tag, 16)) ? 'cloud-files' : 'unknown';
  }
  if (/not a reparse point|is not a reparse point/i.test(output) || /\b4390\b|0x1126/i.test(output)) return 'safe-local';
  return 'unknown';
}

export interface AsyncCloudFilesPathProbeDeps {
  lstat?: typeof fs.promises.lstat;
  probe?: (candidate: string) => Promise<'safe-local' | 'cloud-files' | 'unknown'> | 'safe-local' | 'cloud-files' | 'unknown';
}

/** Async no-follow ancestor probe. It never opens file contents and fails closed on symlink/unknown. */
export async function probeCloudFilesAncestorAsync(
  targetPath: string,
  deps: AsyncCloudFilesPathProbeDeps = {},
): Promise<'safe-local' | 'cloud-files' | 'unknown'> {
  const lstat = deps.lstat ?? fs.promises.lstat;
  const probe = deps.probe ?? ((candidate: string) => probeProfileFileSafetyAsync(candidate));
  const candidates: string[] = [];
  let candidate = path.resolve(targetPath);
  while (true) {
    let stat: fs.Stats;
    try {
      stat = await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const parent = path.dirname(candidate);
        if (parent === candidate) break;
        candidate = parent;
        continue;
      }
      return 'unknown';
    }
    if (stat.isSymbolicLink()) return 'unknown';
    candidates.push(candidate);
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  const states = await Promise.all(candidates.map((value) => Promise.resolve(probe(value)).catch(() => 'unknown' as const)));
  if (states.includes('cloud-files')) return 'cloud-files';
  if (states.includes('unknown')) return 'unknown';
  return 'safe-local';
}

export function isCloudFilesReparseTag(tag: number): boolean {
  const baseTag = (tag & ~CLOUD_FILES_TAG_VARIANT_MASK) >>> 0;
  return baseTag === CLOUD_FILES_TAG_BASE;
}

function combineProfileSafety(states: readonly ('safe-local' | 'cloud-files' | 'unknown')[]): 'safe-local' | 'cloud-files' | 'unknown' {
  if (states.includes('cloud-files')) return 'cloud-files';
  if (states.includes('unknown')) return 'unknown';
  return 'safe-local';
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

async function measureUserDataStepAsync<T>(
  stage: string,
  value: string,
  work: (value: string) => Promise<T>,
  onTiming?: ElectronUserDataOptions['onTiming'],
): Promise<T> {
  const startedAt = process.hrtime.bigint();
  reportTiming(onTiming, stage, 'start', startedAt);
  try {
    const result = await work(value);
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
