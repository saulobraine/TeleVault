'use strict';
// CfApi runtime wiring: builds the sidecar manager, the WebDAV bridge and the watcher.

import * as fs from 'fs';
import * as path from 'path';
import type { Engine } from '../engine';
import { CfApiManager } from '../cfapi';
import type { CfApiSidecarEvent } from '../cfapi';
import { CfApiLifecycle } from '../cfapi/lifecycle';
import type { SidecarLifecycleEvent } from '../cfapi/lifecycle';
import { CfApiRemoteBridge } from '../cfapi/upload-bridge';
import { createWatchFs } from '../cfapi/watch-fs';
import { SyncJournalStore } from '../cfapi/sync-journal';
import { PeriodicLocalScanner } from '../cfapi/periodic-scan';
import { SuppressedPaths, CfApiReconciler } from '../cfapi/reconciler';
import { isExcludedPath } from '../cfapi/sync-exclude';
import { FolderStatusAggregator } from '../cfapi/folder-status';
import { CacheQuotaEvictor } from '../cfapi/cache-evictor';
import { NavigationPaneHelper, deriveNamespaceClsid } from '../cfapi/navigation-pane';
import { ShellSocketServer } from '../cfapi/shell-socket-server';
import { ShellExtRegistrar } from '../cfapi/shell-ext-registrar';
import * as brand from '../brand';
import {
  clearSidecarCache,
  collectEvictableEntries,
  createFolderStatusCallbacks,
  createSidecarPlaceholderOps,
  createSidecarUsnSource,
  defaultSyncRootPath,
  getSidecarCacheStats,
  mapUsnReasonFlags,
  registerExplorerIntegration,
  registerShellExtensionIfPresent,
  resolveIconPath,
  resolveShellExtDllPath,
  resolveSyncJournalPath,
  runBackgroundBootDiscovery,
} from './cfapi-helpers';
import type {
  DefaultSyncRootDeps,
  ExplorerIntegrationDeps,
  PackagedResourceDeps,
  SidecarSender,
} from './cfapi-helpers';
import {
  buildRemoteEntriesFromIndex,
  ensurePlaceholderMaterialized,
  normalizeRelPath,
  scanDiskEntries,
  spawnDiskScanWorker,
} from './cfapi-materialize';
import type { MaterializeIndexNode, MaterializeIndexStore } from './cfapi-materialize';

export {
  buildRemoteEntriesFromIndex,
  collectEvictableEntries,
  createFolderStatusCallbacks,
  createSidecarPlaceholderOps,
  createSidecarUsnSource,
  defaultSyncRootPath,
  ensurePlaceholderMaterialized,
  mapUsnReasonFlags,
  normalizeRelPath,
  registerExplorerIntegration,
  registerShellExtensionIfPresent,
  resolveIconPath,
  resolveShellExtDllPath,
  resolveSyncJournalPath,
  scanDiskEntries,
  spawnDiskScanWorker,
};
export type {
  DefaultSyncRootDeps,
  ExplorerIntegrationDeps,
  MaterializeIndexNode,
  MaterializeIndexStore,
  PackagedResourceDeps,
  SidecarSender,
};

export interface CfApiRuntimeConfig {
  /** Absolute NTFS folder Windows shows as the synced folder. */
  syncRootPath: string;
  /** Periodic missed-file verification interval; defaults to five minutes. */
  periodicScanIntervalMs?: number;
  log: (...args: unknown[]) => void;
  onStateChange?: () => void;
  onHydrationProgress?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationProgress' }>) => void;
  onHydrationError?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationError' }>) => void;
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
  private _periodicScanner: PeriodicLocalScanner | null = null;
  private _periodicBaselineSeeded = false;
  private _bootDiscoveryPromise: Promise<void> | null = null;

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
    const send = this._manager ? (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd) : null;
    return getSidecarCacheStats(this._cfg.syncRootPath, this._engine.config?.cacheSizeGB, send);
  }

  async clearCache(): Promise<{ evictedCount: number; freedBytes: number }> {
    if (!this._manager || !this._journal) {
      return { evictedCount: 0, freedBytes: 0 };
    }
    const send = (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd);
    return clearSidecarCache(this._cfg.syncRootPath, this._journal, send, this._folderStatus);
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
    const tg = this._engine.tg;
    if (!tg) return false;
    fs.mkdirSync(this._cfg.syncRootPath, { recursive: true });
    const manager = new CfApiManager({
      syncRootPath: this._cfg.syncRootPath,
      driveServer: server,
      telegramStorage: tg,
      indexStore: this._engine.index,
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
      fs: createWatchFs(),
      uploads: bridge,
      placeholders: bridge,
      isPlaceholder: async (absPath: string) => {
        const relPath = normalizeRelPath(path.relative(this._cfg.syncRootPath, absPath));
        if (!relPath) return null;
        return this.isPlaceholder(relPath);
      },
      suppressed: suppressedPaths,
      log: this._cfg.log,
    });
    this._running = true;
    this._cfg.log(`CfApi ativo: observando ${this._cfg.syncRootPath}`);
    this._periodicScanner = new PeriodicLocalScanner({
      syncRootPath: this._cfg.syncRootPath,
      intervalMs: this._cfg.periodicScanIntervalMs,
      scan: (signal) => scanDiskEntries(this._cfg.syncRootPath, send, undefined, signal),
      shutdownTimeoutMs: 2500,
      getIndexNode: (indexPath) => {
        const node = this._engine.index.get(indexPath);
        return node ? { type: node.type, size: node.size } : null;
      },
      isBusy: () => !this._running || this._starting || this._lifecycle?.hasInFlightWork() === true,
      runExclusiveScan: <T>(work: () => Promise<T>) => {
        if (!this._running || this._starting || this._bootDiscoveryPromise) {
          return Promise.resolve({ acquired: false as const });
        }
        return this._lifecycle?.runExclusiveScan(work) ?? Promise.resolve({ acquired: false as const });
      },
      dispatch: (event) => this._lifecycle?.handlePeriodicEvent(event) ?? Promise.resolve(false),
      log: this._cfg.log,
    });
    this._periodicScanner.start();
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

  async forceLocalScan(): Promise<'completed' | 'busy' | 'failed' | 'stopped' | 'unavailable'> {
    if (!this._running || !this._periodicScanner) return 'unavailable';
    return this._periodicScanner.runOnce();
  }

  async isPlaceholder(relPath: string): Promise<boolean | null> {
    const manager = this._manager;
    if (!this._running || !manager) return null;
    const cleanPath = normalizeRelPath(relPath);
    if (!cleanPath) return null;
    try {
      const info = await manager.sendCommand({ action: 'getPlaceholderInfo', path: cleanPath }) as { exists?: unknown; isPlaceholder?: unknown } | null;
      if (info?.exists !== true || typeof info.isPlaceholder !== 'boolean') return null;
      return info.isPlaceholder;
    } catch {
      return null;
    }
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
    if (this._bootDiscoveryPromise) return this._bootDiscoveryPromise;
    const work = runBackgroundBootDiscovery({
      syncRootPath: this._cfg.syncRootPath,
      indexStore: this._engine.index,
      journal,
      send,
      cacheEvictor,
      folderStatus: this._folderStatus,
      forwardEvent: (event) => this._forwardLifecycleEvent(event),
      onDiskSnapshot: (entries) => {
        if (this._periodicBaselineSeeded) return;
        this._periodicScanner?.seedBaseline(entries);
        this._periodicBaselineSeeded = true;
      },
      log: this._cfg.log,
    });
    this._bootDiscoveryPromise = work.finally(() => { this._bootDiscoveryPromise = null; });
    return this._bootDiscoveryPromise;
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
    await this._periodicScanner?.stop();
    this._periodicScanner = null;
    this._manager?.cancelPendingCommands('Runtime shutdown');
    await this._bootDiscoveryPromise?.catch(() => {});
    this._folderStatus?.dispose();
    this._folderStatus = null;
    try {
      await this._shellSocket?.stop();
    } catch {
      // Shutdown is best-effort.
    }
    this._shellSocket = null;
    try {
      await this._lifecycle?.stop();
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
