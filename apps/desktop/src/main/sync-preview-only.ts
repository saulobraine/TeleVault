'use strict';

/** Opt-in, pre-bootstrap local-to-cloud candidate listing. Never constructs Engine or an uploader. */
import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Api } from 'telegram';
import { CfApiManager } from '../cfapi';
import type { CfApiConfig } from '../cfapi/protocol';
import { createSyncPlan } from '../cfapi/sync-planner';
import type { SyncMetadataProbe, SyncSnapshotEntry } from '../cfapi/sync-planner';
import type { SyncJobDryRunItem } from '../cfapi/sync-jobs';
import { bigIntOf } from '../telegram/protocol';
import { TelegramStorage } from '../telegram';
import { loadConfig } from './config-store';
import { probeCloudFilesAncestorAsync, probeProfileFileSafetyAsync } from './electron-user-data';
import { scanDiskEntries } from './cfapi-materialize';
import type { DiskEntry } from '../cfapi/discovery';
import type { IndexJson, IndexNode, IndexStore } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import * as cryptoMod from '../crypto';
import * as brand from '../brand';

export type PreviewOnlySafety = 'safe-local' | 'cloud-files' | 'unknown';

export interface PreviewOnlyProfile {
  readonly dataDir: string;
  readonly syncRootPath: string;
  readonly apiId: number;
  readonly apiHash: string;
  readonly session: string;
  readonly channelId: string | number;
  readonly channelHash: string | number;
  readonly masterKey: Buffer;
  readonly lastBackupMsgId: number | null;
  readonly baseIndex: IndexJson | null;
}

export interface SyncPreviewOnlyResult {
  readonly status: 'ready' | 'blocked';
  readonly items: readonly SyncJobDryRunItem[];
  readonly reason?: string;
}

export interface SyncPreviewOnlyDeps {
  readonly createIsolatedUserData: () => Promise<{ path: string; log: (line: string) => void }>;
  readonly probeSafeLocal: (targetPath: string) => Promise<PreviewOnlySafety>;
  readonly setUserData: (path: string) => void;
  readonly waitForReady: () => Promise<void>;
  readonly requestSingleInstanceLock: () => boolean;
  readonly buildReadOnlySidecar: (isolatedUserDataPath: string) => Promise<string> | string;
  readonly loadProfile: (sourceProfile: string) => Promise<PreviewOnlyProfile>;
  readonly probeSyncRootSafety: (rootPath: string) => Promise<PreviewOnlySafety>;
  readonly preview: (profile: PreviewOnlyProfile, isolatedUserDataPath: string, readOnlySidecarPath: string, log: (line: string) => void) => Promise<readonly SyncJobDryRunItem[]>;
}

export interface ReadOnlySidecarProbeManager {
  startReadOnly(): Promise<void>;
  sendCommand(command: Record<string, unknown>): Promise<unknown>;
  shutdownReadOnly(): Promise<void>;
}

/** Start only after the sidecar has confirmed a local, unregistered read-only root. */
export async function runReadOnlySidecarScan<T>(
  manager: ReadOnlySidecarProbeManager,
  scan: (send: (command: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  try {
    await manager.startReadOnly();
    return await scan((command) => manager.sendCommand(command));
  } finally {
    await manager.shutdownReadOnly().catch(() => {});
  }
}

/** Dependency-injected orchestrator: unknown paths stop before profile reads or scans. */
export async function runSyncPreviewOnlyWithDeps(
  deps: SyncPreviewOnlyDeps,
  sourceProfile: string | undefined,
): Promise<SyncPreviewOnlyResult> {
  if (!sourceProfile || !path.isAbsolute(sourceProfile) || sourceProfile.startsWith('\\\\')) {
    return { status: 'blocked', items: [], reason: 'explicit-local-profile-required' };
  }
  let isolated: { path: string; log: (line: string) => void };
  try {
    isolated = await deps.createIsolatedUserData();
  } catch {
    return { status: 'blocked', items: [], reason: 'isolated-temp-unavailable' };
  }
  let profile: PreviewOnlyProfile | null = null;
  try {
    if (await deps.probeSafeLocal(isolated.path) !== 'safe-local') {
      isolated.log('[sync-preview] blocked: isolated-temp-not-local');
      return { status: 'blocked', items: [], reason: 'isolated-temp-not-local' };
    }
    deps.setUserData(isolated.path);
    await deps.waitForReady();
    if (!deps.requestSingleInstanceLock()) return { status: 'blocked', items: [], reason: 'preview-instance-busy' };
    if (await deps.probeSafeLocal(sourceProfile) !== 'safe-local') {
      isolated.log('[sync-preview] blocked: source-profile-not-local');
      return { status: 'blocked', items: [], reason: 'source-profile-not-local' };
    }
    profile = await deps.loadProfile(sourceProfile);
    const syncRootSafety = await deps.probeSyncRootSafety(profile.syncRootPath);
    if (syncRootSafety !== 'safe-local') {
      const reason = syncRootSafety === 'cloud-files' ? 'sync-root-cloud-files' : 'sync-root-safety-unknown';
      isolated.log(`[sync-preview] blocked: ${reason}`);
      return { status: 'blocked', items: [], reason };
    }
    const readOnlySidecarPath = await deps.buildReadOnlySidecar(isolated.path);
    const items = await deps.preview(profile, isolated.path, readOnlySidecarPath, isolated.log);
    return {
      status: 'ready',
      items: items.map(({ path: relativePath, status, reason }) => ({ path: relativePath, status, reason })),
    };
  } catch (error) {
    const candidate = error instanceof Error ? error.message : '';
    const knownBlockers = new Set([
      'readonly-sidecar-source-unavailable',
      'readonly-sidecar-build-failed',
      'readonly-sidecar-capability-unavailable',
      'readonly-syncroot-registered',
      'readonly-syncroot-registration-unknown',
    ]);
    const reason = knownBlockers.has(candidate) ? candidate : 'read-only-preview-preflight-failed';
    isolated.log(`[sync-preview] blocked: ${reason}`);
    return { status: 'blocked', items: [], reason };
  } finally {
    profile?.masterKey.fill(0);
    await fs.promises.rm(isolated.path, { recursive: true, force: true }).catch(() => {});
  }
}

function createIsolatedUserData(): Promise<{ path: string; log: (line: string) => void }> {
  return (async () => {
    const tempRoot = os.tmpdir();
    if (await probeCloudFilesAncestorAsync(tempRoot) !== 'safe-local') throw new Error('temp root is not local');
    const isolatedPath = await fs.promises.mkdtemp(path.join(tempRoot, 'televault-sync-preview-'));
    if (await probeCloudFilesAncestorAsync(isolatedPath) !== 'safe-local') {
      await fs.promises.rm(isolatedPath, { recursive: true, force: true }).catch(() => {});
      throw new Error('isolated path is not local');
    }
    const logPath = path.join(isolatedPath, 'preview.log');
    return {
      path: isolatedPath,
      log: (line) => {
        // Only fixed stage/reason strings are written here; never log profile paths, filenames, or credentials.
        try { fs.appendFileSync(logPath, `${line.replace(/[\r\n]/g, ' ').slice(0, 240)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
      },
    };
  })();
}

async function loadSafePreviewProfile(sourceProfile: string): Promise<PreviewOnlyProfile> {
  const configPath = path.join(sourceProfile, 'config.json');
  if (await probeProfileFileSafetyAsync(sourceProfile) !== 'safe-local' || await probeProfileFileSafetyAsync(configPath) !== 'safe-local') {
    throw new Error('profile path is not safe-local');
  }
  const configStat = fs.lstatSync(configPath);
  if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.size <= 0 || configStat.size > 2 * 1024 * 1024) {
    throw new Error('config file is not a regular bounded file');
  }
  const config = loadConfig(configPath).data;
  const apiId = Number(config.apiId);
  const apiHash = typeof config.apiHash === 'string' ? config.apiHash : '';
  const session = typeof config.session === 'string' ? config.session : '';
  const channel = config.channel as { id?: unknown; hash?: unknown } | null | undefined;
  const masterKeyText = typeof config.masterKey === 'string' ? config.masterKey : '';
  const masterKey = Buffer.from(masterKeyText, 'base64');
  const vault = config.vault as { keyCheck?: unknown } | undefined;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !session
    || !channel || (typeof channel.id !== 'string' && typeof channel.id !== 'number')
    || (typeof channel.hash !== 'string' && typeof channel.hash !== 'number')
    || masterKey.length !== cryptoMod.KEY_SIZE
    || typeof vault?.keyCheck !== 'string'
    || !cryptoMod.verifyMasterKey(masterKey, vault.keyCheck)) {
    masterKey.fill(0);
    throw new Error('preview credentials, channel or remembered vault key unavailable');
  }
  const syncRootPath = typeof config.syncRootPath === 'string' ? config.syncRootPath : '';
  const lastBackupMsgId = Number.isSafeInteger(config.lastBackupMsgId) && Number(config.lastBackupMsgId) > 0
    ? Number(config.lastBackupMsgId)
    : null;
  let baseIndex: IndexJson | null = null;
  const basePath = path.join(sourceProfile, brand.baseIndexFileName);
  if (await probeProfileFileSafetyAsync(basePath) === 'safe-local') {
    try {
      const st = fs.lstatSync(basePath);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 64 * 1024 * 1024) {
        baseIndex = JSON.parse(fs.readFileSync(basePath, 'utf8')) as IndexJson;
      }
    } catch { /* no base means conflicted/incomplete classifications fail closed */ }
  }
  return {
    dataDir: sourceProfile,
    syncRootPath,
    apiId,
    apiHash,
    session,
    channelId: channel.id,
    channelHash: channel.hash,
    masterKey,
    lastBackupMsgId,
    baseIndex,
  };
}

async function probeSyncRootSafety(rootPath: string): Promise<PreviewOnlySafety> {
  if (process.platform !== 'win32' || !/^[a-zA-Z]:\\/.test(rootPath) || rootPath.startsWith('\\\\')) return 'unknown';
  try {
    const stat = fs.lstatSync(rootPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return 'unknown';
    // Never enumerate a Cloud Files root: an already-running provider may receive
    // FETCH_PLACEHOLDERS even though this preview process only probes metadata.
    return await probeCloudFilesAncestorAsync(rootPath);
  } catch {
    return 'unknown';
  }
}

function mapIndexNode(node: IndexNode): SyncSnapshotEntry {
  const parts = Array.isArray(node.parts) ? node.parts : [];
  const partsValid = parts.every((part) => Number.isSafeInteger(part.msgId) && part.msgId > 0
    && !!part.chat && typeof part.chat.type === 'string'
    && typeof part.size === 'number' && Number.isFinite(part.size) && part.size >= 0);
  const size = typeof node.size === 'number' && Number.isFinite(node.size) && node.size >= 0
    ? node.size
    : parts.reduce((sum, part) => sum + (Number(part.size) || 0), 0);
  const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) && node.mtime >= 0 ? node.mtime : undefined;
  const encrypted = parts.some((part) => typeof part.encSize === 'number' && part.encSize > (part.size || 0));
  return {
    path: node.path,
    type: node.type === 'dir' ? 'dir' : 'file',
    exists: true,
    size,
    mtimeMs,
    fileId: node.fileId,
    remoteVersion: indexNodeVersionToken(node),
    metadataKnown: node.type === 'dir' || (mtimeMs !== undefined && partsValid
      && (size === 0 || parts.length > 0)
      && (!encrypted || (!!node.wrappedKey && typeof node.fileId === 'string' && node.fileId.length > 0))),
  };
}

function mapDiskEntry(entry: DiskEntry) {
  return {
    path: entry.path,
    type: entry.type,
    exists: true,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    metadataKnown: entry.placeholderKnown === true,
  } as const;
}

function mapBaseEntries(base: IndexJson | null): SyncSnapshotEntry[] {
  if (!base || !Array.isArray(base.nodes)) return [];
  return base.nodes.map((node) => {
    const entry = mapIndexNode(node);
    return {
      ...entry,
      localBase: { size: entry.size, mtimeMs: entry.mtimeMs },
      remoteBase: { size: entry.size, mtimeMs: entry.mtimeMs },
    };
  });
}

/** True when the module is running out of a packaged app.asar tree. */
export function isPackagedAppPath(appPath: string): boolean {
  return appPath.split(/[\\/]/).some((segment) => segment.endsWith('.asar'));
}

export function buildReadOnlySidecarWithDeps(
  isolatedUserDataPath: string,
  runBuild: (args: { crateDir: string; manifestPath: string; cargoTargetDir: string }) => { status: number | null; error?: unknown },
  fileExists: (targetPath: string) => boolean = fs.existsSync,
  sourceDir = path.resolve(__dirname, '..', '..', 'vendor', 'televault-cfapi'),
): string {
  const crateDir = path.resolve(sourceDir);
  if (isPackagedAppPath(crateDir)) throw new Error('preview-only-dev-only');
  const manifestPath = path.join(crateDir, 'Cargo.toml');
  const cargoTargetDir = path.join(isolatedUserDataPath, `cargo-target-${process.pid}-${randomUUID()}`);
  const outputExe = path.join(cargoTargetDir, 'release', 'televault-cfapi.exe');
  if (!fileExists(manifestPath)) throw new Error('readonly-sidecar-source-unavailable');
  const result = runBuild({ crateDir, manifestPath, cargoTargetDir });
  if (result.error || result.status !== 0 || !fileExists(outputExe)) throw new Error('readonly-sidecar-build-failed');
  return outputExe;
}

async function buildReadOnlySidecar(isolatedUserDataPath: string): Promise<string> {
  if (process.platform !== 'win32') throw new Error('readonly-sidecar-build-failed');
  const defaultSource = path.resolve(__dirname, '..', '..', 'vendor', 'televault-cfapi');
  const sourceDir = process.env.TELEVAULT_SYNC_PREVIEW_CARGO_SOURCE || defaultSource;
  if (await probeCloudFilesAncestorAsync(sourceDir) !== 'safe-local') throw new Error('readonly-sidecar-source-unavailable');
  try {
    const callbacksSource = fs.readFileSync(path.join(sourceDir, 'src', 'callbacks.rs'), 'utf8');
    const mainSource = fs.readFileSync(path.join(sourceDir, 'src', 'main.rs'), 'utf8');
    if (!callbacksSource.includes('fn read_only_action_allowed')
      || !callbacksSource.includes('setReadOnlyRoot')
      || !callbacksSource.includes('querySyncRootRegistration')
      || !callbacksSource.includes('connection: None')
      || !mainSource.includes('TELEVAULT_CFAPI_READ_ONLY')) {
      throw new Error('readonly-sidecar-source-unavailable');
    }
  } catch {
    throw new Error('readonly-sidecar-source-unavailable');
  }
  return buildReadOnlySidecarWithDeps(isolatedUserDataPath, ({ crateDir, manifestPath, cargoTargetDir }) => {
    const result = spawnSync('cargo', ['build', '--locked', '--offline', '--release', '--manifest-path', manifestPath], {
      cwd: crateDir,
      env: { ...process.env, CARGO_TARGET_DIR: cargoTargetDir },
      stdio: 'ignore',
      timeout: 10 * 60 * 1000,
      windowsHide: true,
    });
    return { status: result.status, error: result.error };
  }, fs.existsSync, sourceDir);
}

async function buildReadOnlyPreview(
  profile: PreviewOnlyProfile,
  isolatedUserDataPath: string,
  readOnlySidecarPath: string,
  log: (line: string) => void,
): Promise<readonly SyncJobDryRunItem[]> {
  const tg = new TelegramStorage({
    apiId: profile.apiId,
    apiHash: profile.apiHash,
    session: profile.session,
    log: () => {},
    cacheDir: path.join(isolatedUserDataPath, 'telegram-cache'),
  });
  let manager: CfApiManager | null = null;
  try {
    tg.peer = tg._peerFor({ type: 'channel', id: profile.channelId, hash: profile.channelHash }) as typeof tg.peer;
    if (!tg.peer) throw new Error('configured read-only channel unavailable');
    await tg.connect();
    if (!(await tg.isSessionValid())) throw new Error('Telegram session is not valid');
    const remote = await tg.findLatestIndex(profile.lastBackupMsgId, profile.masterKey);
    let remoteNodes: IndexNode[] = [];
    let remoteMsgId = 0;
    if (remote?.locked) throw new Error('remote index locked');
    if (remote?.same) {
      if (!profile.baseIndex || !Array.isArray(profile.baseIndex.nodes) || !Number.isSafeInteger(remote.msgId)) {
        throw new Error('same remote index but local base is unavailable');
      }
      remoteNodes = profile.baseIndex.nodes;
      remoteMsgId = remote.msgId;
    } else if (remote) {
      if (!remote.data || !Array.isArray(remote.data.nodes) || !Number.isSafeInteger(remote.msgId)) throw new Error('remote index snapshot incomplete');
      remoteNodes = remote.data.nodes;
      remoteMsgId = remote.msgId;
    } else if (profile.lastBackupMsgId) {
      throw new Error('previously known remote index disappeared');
    }

    const remoteEntries = remoteNodes.map(mapIndexNode);
    const baseEntries = mapBaseEntries(profile.baseIndex);
    const readonlyIndex = { list: () => [] } as unknown as IndexStore;
    manager = new CfApiManager({
      syncRootPath: profile.syncRootPath,
      readOnlySidecarPath,
      driveServer: null as unknown as CfApiConfig['driveServer'],
      telegramStorage: tg,
      indexStore: readonlyIndex,
      log: () => {},
    });
    let disk: DiskEntry[];
    try {
      disk = await runReadOnlySidecarScan(manager, (send) => scanDiskEntries(profile.syncRootPath, send));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'readonly-syncroot-registered' || code === 'readonly-syncroot-registration-unknown') throw error;
      throw new Error('readonly-sidecar-capability-unavailable');
    }
    const probes = disk.map((entry): SyncMetadataProbe => ({
      path: entry.path,
      ...(entry.placeholderKnown ? { exists: true } : {}),
      ...(typeof entry.isPlaceholder === 'boolean' ? { isPlaceholder: entry.isPlaceholder } : {}),
      ...(entry.placeholderKnown ? { hydrated: entry.hydrated } : {}),
    }));
    const plan = createSyncPlan({
      syncRootPath: profile.syncRootPath,
      indexRevision: remoteMsgId,
      remoteEntries,
      localEntries: disk.map(mapDiskEntry),
      baseEntries,
      probes,
      placeholderCreateAtomic: false,
    }, { direction: 'local-to-cloud', scope: { kind: 'all' } });
    return plan.items.map(({ path: relativePath, status, reason }) => ({ path: relativePath, status, reason }));
  } finally {
    await tg.disconnect().catch(() => {});
    profile.masterKey.fill(0);
  }
}

/** Production implementation used only by --sync-preview-only, before normal bootstrap. */
export async function startElectronSyncPreviewOnly(sourceProfile?: string): Promise<void> {
  let result: SyncPreviewOnlyResult;
  try {
    result = await runSyncPreviewOnlyWithDeps({
      createIsolatedUserData,
      probeSafeLocal: async (targetPath) => await probeCloudFilesAncestorAsync(targetPath),
      setUserData: (userDataPath) => app.setPath('userData', userDataPath),
      waitForReady: () => app.whenReady().then(() => undefined),
      requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
      buildReadOnlySidecar: (isolatedPath) => buildReadOnlySidecar(isolatedPath),
      loadProfile: async (profilePath) => loadSafePreviewProfile(profilePath),
      probeSyncRootSafety,
      preview: buildReadOnlyPreview,
    }, sourceProfile);
  } catch {
    result = { status: 'blocked', items: [], reason: 'read-only-preview-unavailable' };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  app.quit();
}
