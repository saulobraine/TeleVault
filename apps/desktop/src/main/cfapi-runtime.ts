'use strict';
// CfApi runtime wiring: builds the sidecar manager, the WebDAV bridge and the watcher.

import * as fs from 'fs';
import * as fsp from 'node:fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'node:worker_threads';
import type { RawDiskEntry } from './cfapi-disk-scan-worker';
import type { Engine } from '../engine';
import { CfApiManager } from '../cfapi';
import type { CfApiSidecarEvent } from '../cfapi';
import { CfApiLifecycle } from '../cfapi/lifecycle';
import type { SidecarLifecycleEvent } from '../cfapi/lifecycle';
import { CfApiRemoteBridge } from '../cfapi/upload-bridge';
import { createWatchFs } from '../cfapi/watch-fs';
import { SyncJournalStore } from '../cfapi/sync-journal';
import type { PinState } from '../cfapi/sync-journal';
import { SuppressedPaths, CfApiReconciler } from '../cfapi/reconciler';
import type { PlaceholderOps } from '../cfapi/reconciler';
import { runBootDiscovery } from '../cfapi/discovery';
import type { DiskEntry, RemoteEntry, UsnChange, UsnSource } from '../cfapi/discovery';
import { isExcludedPath } from '../cfapi/sync-exclude';
import { FolderStatusAggregator } from '../cfapi/folder-status';
import type { FolderStatusOptions } from '../cfapi/folder-status';
import { CacheQuotaEvictor } from '../cfapi/cache-evictor';
import type { EvictableEntry } from '../cfapi/cache-evictor';
import { NavigationPaneHelper, deriveNamespaceClsid } from '../cfapi/navigation-pane';
import { ShellSocketServer } from '../cfapi/shell-socket-server';
import { ShellExtRegistrar } from '../cfapi/shell-ext-registrar';
import * as brand from '../brand';

export type SidecarSender = (cmd: Record<string, unknown>) => Promise<unknown>;

export function createFolderStatusCallbacks(
  send: SidecarSender,
): Pick<FolderStatusOptions, 'setInSyncState' | 'notifyShellItem'> {
  return {
    setInSyncState: async (folderPath, inSync) => {
      await send({ action: 'setInSyncState', path: folderPath, state: inSync ? 1 : 2 });
    },
    notifyShellItem: async (folderPath) => {
      await send({ action: 'notifyShellItem', path: folderPath, isDir: true });
    },
  };
}

interface DiskAllocationStat {
  path: string;
  allocatedBytes: number;
  lastAccessMs: number;
  pinState?: PinState;
  inSync?: boolean;
}

export interface ExplorerIntegrationDeps {
  syncRootPath: string;
  iconPath: string;
  send: SidecarSender;
  navPane?: NavigationPaneHelper;
  log?: (...args: unknown[]) => void;
}

export async function registerExplorerIntegration(deps: ExplorerIntegrationDeps): Promise<void> {
  try {
    await deps.send({
      action: 'ensureRootDesktopIni',
      path: deps.syncRootPath,
      iconPath: deps.iconPath,
      infoTip: `${brand.rootDisplayName} — Cofre Criptografado no Telegram`,
    });
  } catch (err) {
    deps.log?.('ensureRootDesktopIni falhou:', err instanceof Error ? err.message : String(err));
  }
  try {
    // WinRT StorageProviderSyncRootManager already owns the Explorer Navigation Pane entry;
    // unregister any legacy custom CLSID to prevent duplicate sidebar entries.
    const helper = deps.navPane ?? new NavigationPaneHelper();
    const clsid = deriveNamespaceClsid(deps.syncRootPath);
    await helper.unregister(clsid);
  } catch (err) {
    deps.log?.('NavigationPaneHelper.unregister falhou:', err instanceof Error ? err.message : String(err));
  }
}

export async function registerShellExtensionIfPresent(opts: {
  dllPath: string;
  syncRootId: string;
  registrar?: ShellExtRegistrar;
  existsSync?: (p: string) => boolean;
  log?: (...args: unknown[]) => void;
}): Promise<boolean> {
  const exists = opts.existsSync ?? fs.existsSync;
  if (!exists(opts.dllPath)) return false;
  try {
    const registrar = opts.registrar ?? new ShellExtRegistrar();
    await registrar.register({ dllPath: opts.dllPath, syncRootId: opts.syncRootId });
    return true;
  } catch (err) {
    opts.log?.('ShellExtRegistrar.register falhou:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function collectEvictableEntries(
  syncRootPath: string,
  journal: SyncJournalStore,
  send: SidecarSender,
): Promise<EvictableEntry[]> {
  const res = await send({ action: 'getDiskAllocationStats', path: syncRootPath }).catch(() => null) as {
    totalAllocatedBytes?: number;
    hydratedFiles?: DiskAllocationStat[];
  } | null;
  const stats = Array.isArray(res?.hydratedFiles) ? res.hydratedFiles : [];
  return stats.map((stat) => {
    const entry = journal.get(stat.path);
    return {
      path: stat.path,
      size: stat.allocatedBytes,
      hydrated: true,
      inSync: stat.inSync ?? entry?.inSync ?? true,
      pinState: stat.pinState ?? entry?.pinState ?? 'unspecified',
      lastAccessMs: stat.lastAccessMs,
    };
  });
}

export function createSidecarPlaceholderOps(syncRootPath: string, send: SidecarSender): PlaceholderOps {
  return {
    createPlaceholder: async (relPath, entry) => {
      await send({ action: 'createPlaceholder', path: relPath, size: entry.size, isDir: entry.type === 'dir', mtimeMs: entry.mtimeMs });
    },
    updatePlaceholder: async (relPath, opts) => {
      await send({ action: 'updatePlaceholder', path: relPath, size: opts.entry.size, mtimeMs: opts.entry.mtimeMs, dehydrate: opts.dehydrate });
    },
    deletePlaceholder: async (relPath) => {
      await send({ action: 'deletePlaceholder', path: relPath });
    },
    renamePlaceholder: async (fromPath, toPath) => {
      await send({ action: 'renamePlaceholder', from: fromPath, to: toPath });
    },
    copyToConflict: async (relPath, conflictPath) => {
      const src = path.join(syncRootPath, relPath);
      const dst = path.join(syncRootPath, conflictPath);
      if (fs.existsSync(src)) fs.copyFileSync(src, dst);
    },
  };
}

interface RawUsnChange {
  usn: number;
  path: string;
  oldPath?: string;
  reason?: UsnChange['reason'];
  reasonFlags?: number;
  pinState?: PinState;
}

export function mapUsnReasonFlags(flags: number): UsnChange['reason'] {
  if ((flags & 0x00000200) !== 0) return 'delete';
  if ((flags & 0x00002000) !== 0) return 'rename';
  if ((flags & 0x00000100) !== 0) return 'create';
  if ((flags & 0x00100000) !== 0) return 'pin';
  return 'edit';
}

export function createSidecarUsnSource(syncRootPath: string, send: SidecarSender): UsnSource {
  return {
    queryUsnJournal: async () => {
      const res = await send({ action: 'queryUsnJournal', syncRootPath }) as { journalId?: string; nextUsn?: number } | null;
      if (!res || typeof res.journalId !== 'string' || typeof res.nextUsn !== 'number') return null;
      return { journalId: res.journalId, nextUsn: res.nextUsn };
    },
    readUsnChanges: async (journalId, sinceUsn) => {
      const res = await send({ action: 'readUsnChanges', syncRootPath, journalId, startUsn: sinceUsn }) as {
        wrapped?: boolean;
        nextUsn?: number;
        changes?: RawUsnChange[];
      } | null;
      const rawChanges = Array.isArray(res?.changes) ? res.changes : [];
      const changes: UsnChange[] = rawChanges.map((item) => ({
        usn: item.usn,
        path: item.path,
        oldPath: item.oldPath,
        reason: item.reason ?? mapUsnReasonFlags(item.reasonFlags ?? 0),
        pinState: item.pinState,
      }));
      return {
        wrapped: Boolean(res?.wrapped),
        nextUsn: typeof res?.nextUsn === 'number' ? res.nextUsn : sinceUsn,
        changes,
      };
    },
  };
}

const PLACEHOLDER_INFO_BATCH = 8;

/** Runs SyncRoot disk traversal in an isolated worker thread so readdir/stat never block Electron's main thread. */
export function spawnDiskScanWorker(syncRootPath: string): Promise<RawDiskEntry[]> {
  return new Promise((resolve, reject) => {
    const workerPath = path.join(__dirname, 'cfapi-disk-scan-worker.js');
    const worker = new Worker(workerPath, { workerData: { syncRootPath } });
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    worker.once('message', (msg: { ok?: boolean; entries?: RawDiskEntry[]; error?: string }) => {
      if (msg?.ok) {
        finish(() => resolve(Array.isArray(msg.entries) ? msg.entries : []));
        return;
      }
      finish(() => reject(new Error(msg?.error || 'Disk scan worker failed')));
    });

    worker.once('error', (err) => finish(() => reject(err)));
    worker.once('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error(`Disk scan worker exited with code ${code}`)));
    });
  });
}

async function queryFilePlaceholderEntry(raw: RawDiskEntry, send: SidecarSender): Promise<DiskEntry> {
  const info = await send({ action: 'getPlaceholderInfo', path: raw.path }).catch(() => null) as {
    fileId?: string | null;
    localFileId?: string | null;
    pinState?: PinState;
    hydrated?: boolean;
  } | null;
  return {
    path: raw.path,
    type: 'file',
    size: raw.size,
    mtimeMs: raw.mtimeMs,
    localFileId: info?.fileId ?? info?.localFileId ?? null,
    pinState: info?.pinState ?? 'unspecified',
    hydrated: info?.hydrated ?? true,
  };
}

export async function scanDiskEntries(
  syncRootPath: string,
  send: SidecarSender,
  scanWorker: (root: string) => Promise<RawDiskEntry[]> = spawnDiskScanWorker,
): Promise<DiskEntry[]> {
  const rawEntries = await scanWorker(syncRootPath);
  const entries: DiskEntry[] = [];
  const fileQueue: RawDiskEntry[] = [];

  for (const raw of rawEntries) {
    if (raw.type === 'dir') {
      entries.push({ path: raw.path, type: 'dir', size: 0, mtimeMs: 0, localFileId: null, pinState: 'unspecified', hydrated: true });
      continue;
    }
    fileQueue.push(raw);
  }

  for (let i = 0; i < fileQueue.length; i += PLACEHOLDER_INFO_BATCH) {
    const batch = fileQueue.slice(i, i + PLACEHOLDER_INFO_BATCH);
    const resolved = await Promise.all(batch.map((item) => queryFilePlaceholderEntry(item, send)));
    entries.push(...resolved);
  }
  return entries;
}

export interface CfApiRuntimeConfig {
  /** Absolute NTFS folder Windows shows as the synced folder. */
  syncRootPath: string;
  log: (...args: unknown[]) => void;
  onStateChange?: () => void;
  onHydrationProgress?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationProgress' }>) => void;
  onHydrationError?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationError' }>) => void;
}

export function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export interface MaterializeIndexNode {
  path: string;
  type: string;
  fileId?: string;
  size?: number;
  mtime?: number;
  ctime?: number;
  parts?: Array<{ msgId?: number; size?: number; encSize?: number }>;
}

export interface MaterializeIndexStore {
  get(indexPath: string): MaterializeIndexNode | null | undefined;
}

function buildTargetPlaceholderPayload(relPath: string, node: MaterializeIndexNode): Record<string, unknown> {
  const isDir = node.type === 'dir';
  const parts = Array.isArray(node.parts) ? node.parts : [];
  const size = isDir ? 0 : (Number(node.size) || parts.reduce((sum, part) => sum + (part.size || 0), 0));
  const encSize = isDir ? 0 : parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
  const firstPart = parts[0];
  const fileId = node.fileId || (firstPart?.msgId ? String(firstPart.msgId) : `/${relPath}`);
  const mtimeMs = Number(node.mtime) || 0;
  const creationTimeMs = Number(node.ctime ?? node.mtime) || 0;
  return {
    action: 'createPlaceholder',
    path: relPath,
    isDir,
    fileId,
    partIndex: 0,
    blockIndex: 0,
    size,
    encSize,
    chunkSize: size,
    mtimeMs,
    creationTimeMs,
  };
}

function defaultExistsAsync(targetPath: string): Promise<boolean> {
  return fsp.access(targetPath).then(() => true, () => false);
}

/**
 * Ensures parent directories and the target placeholder exist on disk before
 * `hydratePlaceholder` or `dehydratePlaceholder` runs on an unexpanded subfolder item.
 */
export async function ensurePlaceholderMaterialized(
  syncRootPath: string,
  rawRelPath: string,
  indexStore: MaterializeIndexStore | null | undefined,
  sendCommand: SidecarSender,
  existsAsync: (targetPath: string) => Promise<boolean> = defaultExistsAsync,
): Promise<void> {
  const relPath = normalizeRelPath(rawRelPath);
  if (!relPath) return;
  if (await existsAsync(path.join(syncRootPath, relPath))) return;

  const segments = relPath.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const segPath = segments.slice(0, i + 1).join('/');
    if (await existsAsync(path.join(syncRootPath, segPath))) continue;
    const dirNode = indexStore?.get(`/${segPath}`);
    await sendCommand({
      action: 'createPlaceholder',
      path: segPath,
      isDir: true,
      size: 0,
      encSize: 0,
      fileId: `/${segPath}`,
      partIndex: 0,
      blockIndex: 0,
      chunkSize: 0,
      mtimeMs: Number(dirNode?.mtime) || 0,
      creationTimeMs: Number(dirNode?.ctime ?? dirNode?.mtime) || 0,
    });
  }

  const targetNode = indexStore?.get(`/${relPath}`);
  if (!targetNode) return;
  await sendCommand(buildTargetPlaceholderPayload(relPath, targetNode));
}

/** Projects IndexStore nodes into RemoteEntry records for boot discovery reconciliation. */
export function buildRemoteEntriesFromIndex(
  indexStore: { nodes?: Map<string, { path: string; type: string; fileId?: string; size?: number; mtime?: number }> } | null | undefined,
): RemoteEntry[] {
  if (!indexStore?.nodes) return [];
  const entries: RemoteEntry[] = [];
  for (const node of indexStore.nodes.values()) {
    const relPath = normalizeRelPath(node.path || '');
    if (!relPath) continue;
    entries.push({
      path: relPath,
      type: node.type === 'dir' ? 'dir' : 'file',
      id: node.fileId || node.path,
      size: Number(node.size) || 0,
      mtimeMs: Number(node.mtime) || 0,
    });
  }
  return entries;
}

export interface PackagedResourceDeps {
  resourcesPath?: string;
  existsSync?: (targetPath: string) => boolean;
}

function resolvePackagedResource(relativeSegments: string[], deps: PackagedResourceDeps = {}): string {
  const rel = path.join(...relativeSegments);
  const resourcesPath = deps.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const candidates = [
    resourcesPath ? path.join(resourcesPath, rel) : null,
    path.join(__dirname, '..', '..', rel),
    path.join(path.dirname(process.execPath), 'resources', rel),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates.find((candidate): candidate is string => Boolean(candidate)) ?? path.join(__dirname, '..', '..', rel);
}

export function resolveIconPath(deps: PackagedResourceDeps = {}): string {
  return resolvePackagedResource(['assets', 'icon.ico'], deps);
}

export function resolveShellExtDllPath(deps: PackagedResourceDeps = {}): string {
  return resolvePackagedResource(['vendor', 'televault-shellext', 'bin', 'televault_shellext.dll'], deps);
}

export function resolveSyncJournalPath(dataDir: string | undefined, syncRootPath: string): string {
  const trimmed = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (trimmed) return path.join(trimmed, 'cfapi-sync-journal.db');
  return path.join(syncRootPath, '.sync_journal.db');
}

export interface DefaultSyncRootDeps {
  homedir?: () => string;
  appData?: string;
  existsSync?: (targetPath: string) => boolean;
  readdirSync?: (targetPath: string) => string[];
}

function hasDirectoryContent(
  directoryPath: string,
  existsSync: (targetPath: string) => boolean,
  readdirSync: (targetPath: string) => string[],
): boolean {
  if (!existsSync(directoryPath)) return false;
  try {
    return readdirSync(directoryPath).length > 0;
  } catch {
    return false;
  }
}

/**
 * Single source of truth for the SyncRoot folder. New installs use
 * `%USERPROFILE%\TeleVault`, while existing `%APPDATA%\TeleVault\SyncRoot`
 * folders that already contain data are preserved to avoid orphaning user data.
 */
export function defaultSyncRootPath(deps: DefaultSyncRootDeps = {}): string {
  const resolveHome = deps.homedir ?? os.homedir;
  const homeDir = resolveHome();
  const appData = deps.appData
    ?? (process.env.APPDATA || path.join(process.env.USERPROFILE || homeDir, 'AppData', 'Roaming'));
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readdirSync = deps.readdirSync ?? ((targetPath: string) => fs.readdirSync(targetPath));

  const legacyPath = path.join(appData, brand.rootDisplayName, 'SyncRoot');
  if (hasDirectoryContent(legacyPath, existsSync, readdirSync)) return legacyPath;

  return path.join(homeDir, brand.rootDisplayName);
}

/**
 * Owns the CfApi sidecar and its watcher. Every failure is contained: the
 * rclone mount is the fallback and must never be taken down by CfApi.
 */
export class CfApiRuntime {
  private readonly _engine: Engine;
  private readonly _cfg: CfApiRuntimeConfig;
  private _manager: CfApiManager | null = null;
  private _lifecycle: CfApiLifecycle | null = null;
  private _journal: SyncJournalStore | null = null;
  private _suppressedPaths: SuppressedPaths | null = null;
  private _reconciler: CfApiReconciler | null = null;
  private _folderStatus: FolderStatusAggregator | null = null;
  private _cacheEvictor: CacheQuotaEvictor | null = null;
  private _shellSocket: ShellSocketServer | null = null;
  private _running = false;
  private _starting = false;
  private _stopRequested = false;
  private _startPromise: Promise<boolean> | null = null;

  constructor(engine: Engine, cfg: CfApiRuntimeConfig) {
    this._engine = engine;
    this._cfg = cfg;
  }

  get running(): boolean {
    return this._running;
  }

  get starting(): boolean {
    return this._starting;
  }

  get syncRootPath(): string {
    return this._cfg.syncRootPath;
  }

  setSyncRootPath(syncRootPath: string): void {
    this._cfg.syncRootPath = syncRootPath;
  }

  async getCacheStats(): Promise<{
    mode: 'cfapi';
    totalAllocatedBytes: number;
    maxCacheBytes: number;
    hydratedCount: number;
    hydratedFiles: Array<{ path: string; allocatedBytes: number; lastAccessMs: number; pinState: string; inSync: boolean }>;
  }> {
    const maxCacheBytes = Math.max(1, Number(this._engine.config?.cacheSizeGB) || 10) * 1024 * 1024 * 1024;
    if (!this._manager) {
      return { mode: 'cfapi', totalAllocatedBytes: 0, maxCacheBytes, hydratedCount: 0, hydratedFiles: [] };
    }
    const res = await this._manager.sendCommand({
      action: 'getDiskAllocationStats',
      path: this._cfg.syncRootPath,
    }).catch(() => null) as {
      totalAllocatedBytes?: number;
      hydratedFiles?: Array<{ path: string; allocatedBytes: number; lastAccessMs: number; pinState: string; inSync: boolean }>;
    } | null;
    const hydratedFiles = Array.isArray(res?.hydratedFiles) ? res.hydratedFiles : [];
    const totalAllocatedBytes = Number(res?.totalAllocatedBytes) || 0;
    return {
      mode: 'cfapi',
      totalAllocatedBytes,
      maxCacheBytes,
      hydratedCount: hydratedFiles.length,
      hydratedFiles,
    };
  }

  async clearCache(): Promise<{ evictedCount: number; freedBytes: number }> {
    if (!this._manager || !this._journal) {
      return { evictedCount: 0, freedBytes: 0 };
    }
    const send = (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd);
    const entries = await collectEvictableEntries(this._cfg.syncRootPath, this._journal, send);
    const sizeByPath = new Map(entries.map((entry) => [entry.path, entry.size]));
    const evictor = new CacheQuotaEvictor({
      cacheSizeGB: 1e-9,
      dehydratePlaceholder: async (relPath: string) => {
        await send({ action: 'dehydratePlaceholder', path: relPath });
        this._folderStatus?.setFileState(relPath, 'online-only');
      },
    });
    const evicted = await evictor.evictIfNeeded(entries);
    const freedBytes = evicted.reduce((sum, rel) => sum + (sizeByPath.get(rel) || 0), 0);
    return { evictedCount: evicted.length, freedBytes };
  }

  async performFileAction(
    action: 'pin' | 'dehydrate' | 'syncFolder',
    relPath: string,
  ): Promise<{ ok: boolean; action: string; path: string }> {
    if (!this._manager) {
      throw new Error('Sidecar CFAPI não está ativo.');
    }
    const cleanPath = normalizeRelPath(relPath);
    const send = (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd);
    if (action === 'pin') {
      await ensurePlaceholderMaterialized(this._cfg.syncRootPath, cleanPath, this._engine.index, send);
      await send({ action: 'hydratePlaceholder', path: cleanPath });
      this._folderStatus?.setFileState(cleanPath, 'pinned');
      return { ok: true, action, path: cleanPath };
    }
    if (action === 'dehydrate') {
      await ensurePlaceholderMaterialized(this._cfg.syncRootPath, cleanPath, this._engine.index, send);
      await send({ action: 'dehydratePlaceholder', path: cleanPath });
      this._folderStatus?.setFileState(cleanPath, 'online-only');
      return { ok: true, action, path: cleanPath };
    }
    if (this._journal && this._cacheEvictor) {
      await this._runBackgroundBootDiscovery(
        this._journal,
        (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd),
        this._cacheEvictor,
      );
    }
    return { ok: true, action, path: relPath };
  }

  async start(): Promise<boolean> {
    if (this._running) return true;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._startImpl().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  private async _abortIfStopped(): Promise<boolean> {
    if (!this._stopRequested) return false;
    await this._cleanup();
    return true;
  }

  private _forwardLifecycleEvent(event: SidecarLifecycleEvent): Promise<void> {
    if (!this._lifecycle) return Promise.resolve();
    return Promise.resolve(this._lifecycle.handleSidecarEvent(event)).catch((err) => {
      this._cfg.log('CfApi lifecycle event falhou:', err instanceof Error ? err.message : String(err));
    });
  }

  private async _bootRuntime(server: NonNullable<Engine['server']>): Promise<boolean> {
    fs.mkdirSync(this._cfg.syncRootPath, { recursive: true });
    type ManagerCfg = ConstructorParameters<typeof CfApiManager>[0];
    const manager = new CfApiManager({
      syncRootPath: this._cfg.syncRootPath,
      driveServer: server,
      telegramStorage: this._engine.tg as unknown as ManagerCfg['telegramStorage'],
      indexStore: this._engine.index as unknown as ManagerCfg['indexStore'],
      log: this._cfg.log,
      onFileClosed: (event) => this._forwardLifecycleEvent(event),
      onDeleteCompleted: (event) => this._forwardLifecycleEvent(event),
      onRenameCompleted: (event) => this._forwardLifecycleEvent(event),
      onDehydrateCompleted: (event) => this._cfg.log(`Desidratação concluída: ${event.path}`),
      onHydrationProgress: (event) => this._cfg.onHydrationProgress?.(event),
      onHydrationError: (event) => {
        this._cfg.log(`Erro de hidratação (${event.path}): ${event.error}`);
        this._cfg.onHydrationError?.(event);
      },
    });
    await manager.start();
    this._manager = manager;
    if (await this._abortIfStopped()) return false;

    const send: SidecarSender = (cmd) => manager.sendCommand(cmd);
    const journalPath = resolveSyncJournalPath(this._engine.dataDir, this._cfg.syncRootPath);
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    const journal = new SyncJournalStore(journalPath);
    const suppressedPaths = new SuppressedPaths(3000);
    const folderStatus = new FolderStatusAggregator(createFolderStatusCallbacks(send));
    const cacheSizeGB = Number((this._engine as { config?: { cacheSizeGB?: number } }).config?.cacheSizeGB ?? 10);
    const cacheEvictor = new CacheQuotaEvictor({
      cacheSizeGB,
      dehydratePlaceholder: async (relPath) => {
        await send({ action: 'dehydratePlaceholder', path: relPath });
      },
    });
    this._journal = journal;
    this._suppressedPaths = suppressedPaths;
    this._folderStatus = folderStatus;
    this._cacheEvictor = cacheEvictor;
    this._reconciler = new CfApiReconciler({
      journal,
      suppressedPaths,
      placeholderOps: createSidecarPlaceholderOps(this._cfg.syncRootPath, send),
    });

    // The bridge speaks plain WebDAV to the loopback server and forwards
    // in-sync state to the sidecar through the manager's own command channel.
    const bridge = new CfApiRemoteBridge({
      syncRootPath: this._cfg.syncRootPath,
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: server.token ?? '',
      send: (cmd) => manager.sendCommand(cmd),
      log: this._cfg.log,
    });

    this._lifecycle = new CfApiLifecycle({
      syncRootPath: this._cfg.syncRootPath,
      fs: createWatchFs() as unknown as ConstructorParameters<typeof CfApiLifecycle>[0]['fs'],
      uploads: bridge,
      placeholders: bridge,
      suppressed: suppressedPaths,
      log: this._cfg.log,
    });
    this._running = true;
    this._cfg.log(`CfApi ativo: observando ${this._cfg.syncRootPath}`);
    setImmediate(() => {
      if (!this._running || this._stopRequested) return;
      this._lifecycle?.start();
    });

    // Run placeholder population, boot discovery, and Explorer integration asynchronously so start() and IPC estado never block.
    void manager.createPlaceholdersFromIndex().catch((err) => {
      this._cfg.log('createPlaceholdersFromIndex falhou:', err instanceof Error ? err.message : String(err));
    });
    const iconPath = resolveIconPath();
    const dllPath = resolveShellExtDllPath();
    const shellSocket = new ShellSocketServer({
      syncRootPath: this._cfg.syncRootPath,
      getState: async (relPath) => {
        const entry = journal.get(relPath);
        return {
          status: entry?.inSync ? 'synced' : 'pending',
          inSync: entry?.inSync ?? true,
        };
      },
      getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
      invokeCommand: async (command, relPath) => {
        if (command === 'pin') await send({ action: 'hydratePlaceholder', path: relPath });
        if (command === 'unpin') await send({ action: 'dehydratePlaceholder', path: relPath });
        if (command === 'sync') this._forwardLifecycleEvent({ event: 'fileClosed', path: relPath });
      },
    });
    this._shellSocket = shellSocket;
    void shellSocket.start().catch((err) => {
      this._cfg.log('ShellSocketServer.start falhou:', err instanceof Error ? err.message : String(err));
    });
    void registerShellExtensionIfPresent({
      dllPath,
      syncRootId: `${brand.rootDisplayName}!default`,
      log: this._cfg.log,
    });
    void registerExplorerIntegration({
      syncRootPath: this._cfg.syncRootPath,
      iconPath,
      send,
      log: this._cfg.log,
    });
    void this._runBackgroundBootDiscovery(journal, send, cacheEvictor);
    return true;
  }

  setVaultLocked(locked: boolean): void {
    this._shellSocket?.setVaultLocked(locked);
  }

  async unregisterShellExtension(): Promise<void> {
    await new ShellExtRegistrar().unregister({ syncRootId: `${brand.rootDisplayName}!default` });
  }

  async unregisterNavigationPane(): Promise<void> {
    const clsid = deriveNamespaceClsid(this._cfg.syncRootPath);
    await new NavigationPaneHelper().unregister(clsid);
  }

  private async _runBackgroundBootDiscovery(
    journal: SyncJournalStore,
    send: SidecarSender,
    cacheEvictor: CacheQuotaEvictor,
  ): Promise<void> {
    try {
      const usnSource = createSidecarUsnSource(this._cfg.syncRootPath, send);
      const diskEntries = await scanDiskEntries(this._cfg.syncRootPath, send);
      const remoteEntries = buildRemoteEntriesFromIndex(this._engine.index);
      await runBootDiscovery({
        journal,
        remoteEntries,
        diskEntries,
        usnSource,
        onLocalCreate: async (rawRel) => {
          const relPath = normalizeRelPath(rawRel);
          if (!relPath) return;
          this._folderStatus?.setFileState(relPath, 'pending');
          await this._forwardLifecycleEvent({ event: 'fileClosed', path: relPath });
        },
        onLocalEdit: async (rawRel) => {
          const relPath = normalizeRelPath(rawRel);
          if (!relPath) return;
          this._folderStatus?.setFileState(relPath, 'pending');
          await this._forwardLifecycleEvent({ event: 'fileClosed', path: relPath });
        },
        onLocalRename: async (rawFrom, rawTo) => {
          const fromPath = normalizeRelPath(rawFrom);
          const toPath = normalizeRelPath(rawTo);
          if (!fromPath || !toPath) return;
          this._folderStatus?.removeFile(fromPath);
          this._folderStatus?.setFileState(toPath, 'pending');
          await this._forwardLifecycleEvent({ event: 'renameCompleted', fromPath, path: toPath });
        },
        onLocalDelete: async (rawRel) => {
          const relPath = normalizeRelPath(rawRel);
          if (!relPath) return;
          this._folderStatus?.removeFile(relPath);
          await this._forwardLifecycleEvent({ event: 'deleteCompleted', path: relPath });
        },
        onPinChange: async (relPath, pinState) => {
          const action = pinState === 'pinned' ? 'hydratePlaceholder' : 'dehydratePlaceholder';
          await send({ action, path: relPath });
          this._folderStatus?.setFileState(relPath, pinState === 'pinned' ? 'pinned' : 'online-only');
        },
      });
      const evictable = await collectEvictableEntries(this._cfg.syncRootPath, journal, send);
      await cacheEvictor.evictIfNeeded(evictable);
    } catch (err) {
      this._cfg.log('CfApi boot discovery falhou:', err instanceof Error ? err.message : String(err));
    }
  }

  private async _startImpl(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const server = this._engine.server;
    if (!server) return false;

    this._stopRequested = false;
    this._starting = true;
    this._cfg.onStateChange?.();

    try {
      return await this._bootRuntime(server);
    } catch (err) {
      this._cfg.log('CfApi indisponível, mantendo o modo rclone:', err instanceof Error ? err.message : String(err));
      await this._cleanup();
      return false;
    } finally {
      this._starting = false;
      this._cfg.onStateChange?.();
    }
  }

  private async _cleanup(): Promise<void> {
    this._running = false;
    this._folderStatus?.dispose();
    this._folderStatus = null;
    try {
      await this._shellSocket?.stop();
    } catch {
      // Shutdown is best-effort.
    }
    this._shellSocket = null;
    try {
      this._lifecycle?.stop();
    } catch {
      // Shutdown is best-effort.
    }
    this._lifecycle = null;
    try {
      await this._manager?.disconnectSyncRoot();
    } catch {
      // The sidecar may already be gone.
    }
    this._manager = null;
  }

  async stop(): Promise<void> {
    this._stopRequested = true;
    this._running = false;
    await this._cleanup();
    this._cfg.onStateChange?.();
  }
}
