'use strict';
// CfApi runtime wiring: builds the sidecar manager, the WebDAV bridge and the watcher.

import * as fs from 'fs';
import * as path from 'path';
import type { Engine } from '../engine';
import type { ContextActionResult } from '../engine/engine-types';
import type { IndexNode, IndexJson } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import { CfApiManager } from '../cfapi';
import type { CfApiSidecarEvent } from '../cfapi';
import { CfApiLifecycle } from '../cfapi/lifecycle';
import { SyncJobBusyError, SyncJobService } from '../cfapi/sync-jobs';
import type { SyncJobDryRunResult, SyncJobPreviewResult, SyncJobSnapshot, SyncJobStartResult } from '../cfapi/sync-jobs';
import { joinSyncRoot } from '../cfapi/sync-bridge';
import type { LocalEventKind } from '../cfapi/sync-bridge';
import { createSyncPlan } from '../cfapi/sync-planner';
import { diskEntryToSnapshotEntry, indexNodeEntry, localIndexEntryFromNode } from '../cfapi/sync-snapshot';
import type { SyncMetadataProbe, SyncPlanRequest, SyncPlannerSnapshot, SyncSnapshotEntry } from '../cfapi/sync-planner';
import type { SidecarLifecycleEvent } from '../cfapi/lifecycle';
import { CfApiRemoteBridge } from '../cfapi/upload-bridge';
import { clampTransfers } from '../tuning';
import { createWatchFs } from '../cfapi/watch-fs';
import { SyncJournalStore } from '../cfapi/sync-journal';
import { PeriodicLocalScanner } from '../cfapi/periodic-scan';
import { SuppressedPaths, CfApiReconciler } from '../cfapi/reconciler';
import { isExcludedPath } from '../cfapi/sync-exclude';
import { FolderStatusAggregator } from '../cfapi/folder-status';
import { CacheQuotaEvictor } from '../cfapi/cache-evictor';
import { NavigationPaneHelper, deriveNamespaceClsid } from '../cfapi/navigation-pane';
import { ShellSocketServer } from '../cfapi/shell-socket-server';
import { classifyContextItem, ContextPathLock, normalizeContextPath } from '../cfapi/context-actions';
import { createShellCommandHandler } from '../cfapi/shell-command-handler';
import { ThumbnailService, resolveLocalThumbnailPath } from './thumbnail-service';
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
  onOpenInApp?: (relPath: string) => Promise<void> | void;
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
  private _syncJobs: SyncJobService | null = null;
  private _remoteSyncIndexCache: { tg: NonNullable<Engine['tg']>; peer: unknown; msgId: number; nodes: IndexNode[] } | null = null;
  private _periodicBaselineSeeded = false;
  private _bootDiscoveryPromise: Promise<void> | null = null;
  private _reclaimInFlight: Promise<void> | null = null;
  private readonly _pendingShellNotifyDirs = new Set<string>();
  private readonly _inFlightRemoteSyncs = new Map<string, Promise<void>>();
  private _shellNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _contextPathLock = new ContextPathLock();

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
    skippedCount: number;
    statsComplete: boolean;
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
  ): Promise<ContextActionResult & { dehydratedCount?: number }> {
    if (!this._manager) {
      throw new Error('Sidecar CFAPI não está ativo.');
    }
    const cleanPath = normalizeContextPath(relPath);
    return this._contextPathLock.run(cleanPath, async () => {
    const send = (cmd: Record<string, unknown>) => this._manager!.sendCommand(cmd);
    if (action === 'pin') {
      const itemType = classifyContextItem(this._cfg.syncRootPath, cleanPath, this._engine.index);
      await ensurePlaceholderMaterialized(this._cfg.syncRootPath, cleanPath, this._engine.index, send);
      if (itemType === 'dir') {
        const response = await send({ action: 'hydrateRecursive', path: cleanPath }) as {
          hydratedRecursive?: boolean;
          hydratedCount?: number;
          skippedCount?: number;
          errors?: unknown;
        };
        if (response?.hydratedRecursive !== true) {
          throw new Error('O sidecar não confirmou a hidratação recursiva da pasta.');
        }
        const errors = Array.isArray(response.errors)
          ? response.errors.filter((item): item is string => typeof item === 'string')
          : [];
        if (errors.length === 0) this._folderStatus?.setFileState(cleanPath, 'pinned');
        return {
          ok: errors.length === 0,
          action,
          path: cleanPath,
          itemType,
          processedCount: Math.max(0, Number(response.hydratedCount) || 0) + Math.max(0, Number(response.skippedCount) || 0),
          successCount: Math.max(0, Number(response.hydratedCount) || 0),
          skippedCount: Math.max(0, Number(response.skippedCount) || 0),
          failedCount: errors.length,
          errors,
        };
      }
      await send({ action: 'hydratePlaceholder', path: cleanPath });
      this._folderStatus?.setFileState(cleanPath, 'pinned');
      return { ok: true, action, path: cleanPath, itemType };
    }
    if (action === 'dehydrate') {
      const itemType = classifyContextItem(this._cfg.syncRootPath, cleanPath, this._engine.index);
      const isDirectory = itemType === 'dir';

      await ensurePlaceholderMaterialized(this._cfg.syncRootPath, cleanPath, this._engine.index, send);
      if (isDirectory) {
        const response = await send({ action: 'dehydrateRecursive', path: cleanPath }) as {
          dehydratedRecursive?: boolean;
          dehydratedCount?: number;
          skippedCount?: number;
          errors?: unknown;
        };
        if (response?.dehydratedRecursive !== true) {
          throw new Error('O sidecar não confirmou a desidratação recursiva da pasta.');
        }
        const errors = Array.isArray(response.errors)
          ? response.errors.filter((item): item is string => typeof item === 'string')
          : [];
        return {
          ok: errors.length === 0,
          action,
          path: cleanPath,
          dehydratedCount: Math.max(0, Number(response.dehydratedCount) || 0),
          skippedCount: Math.max(0, Number(response.skippedCount) || 0),
          errors,
        };
      }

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
    return { ok: true, action, path: cleanPath };
    });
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
    // Shared with the watcher: a placeholder conversion must not echo back as
    // a local create, or every boot re-uploads the whole index.
    const suppressedPaths = new SuppressedPaths(3000);
    const manager = new CfApiManager({
      syncRootPath: this._cfg.syncRootPath,
      driveServer: server,
      telegramStorage: tg,
      indexStore: this._engine.index,
      suppressedPaths,
      log: this._cfg.log,
      onFileClosed: (event) => this._forwardLifecycleEvent(event),
      onDeleteCompleted: (event) => this._forwardLifecycleEvent(event),
      onRenameCompleted: (event) => this._forwardLifecycleEvent(event),
      onDehydrateCompleted: (event) => this._cfg.log(`Desidratação concluída: ${event.path}`),
      onHydrationProgress: (event) => {
        this._syncJobs?.reportHydrationProgress(event.path, event.bytesDone, event.bytesTotal);
        this._cfg.onHydrationProgress?.(event);
      },
      onHydrationError: (event) => {
        this._cfg.log(`Erro de hidratação (${event.path}) [${event.code ?? "UNKNOWN"}]: ${event.error}`);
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
    const folderStatus = new FolderStatusAggregator(
      createFolderStatusCallbacks(send, this._cfg.log, this._cfg.syncRootPath),
    );
    const cacheSizeGB = Number((this._engine as { config?: { cacheSizeGB?: number } }).config?.cacheSizeGB ?? 10);
    const cacheEvictor = new CacheQuotaEvictor({
      cacheSizeGB,
      dehydratePlaceholder: async (relPath) => {
        await send({ action: 'dehydratePlaceholder', path: relPath });
      },
      onDehydrateError: ({ failures, firstError }) => {
        this._cfg.log(`Falha ao desidratar para liberar espaço: ${failures} arquivo(s) (ex.: ${firstError instanceof Error ? firstError.message : String(firstError)}); lote continua nos próximos candidatos.`);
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
      // The backstop divides its throughput floor across concurrent uploads, so
      // it must know the same parallelism the user configured.
      maxConcurrent: clampTransfers(this._engine.config?.transfersSimultaneas),
      idleTimeoutMs: Number((this._engine as { config?: { uploadIdleTimeoutMs?: number } }).config?.uploadIdleTimeoutMs) || undefined,
      log: this._cfg.log,
    });

    this._lifecycle = new CfApiLifecycle({
      syncRootPath: this._cfg.syncRootPath,
      fs: createWatchFs(),
      uploads: bridge,
      placeholders: bridge,
      // Live producer cap: reads the same setting the DriveServer pool enforces.
      getMaxConcurrent: () => clampTransfers(this._engine.config?.transfersSimultaneas),
      isPlaceholder: async (absPath: string) => {
        const relPath = normalizeRelPath(path.relative(this._cfg.syncRootPath, absPath));
        if (!relPath) return null;
        return this.isPlaceholder(relPath);
      },
      suppressed: suppressedPaths,
      localIndex: {
        fingerprintOf: (indexPath) => {
          const node = this._engine.index.get(indexPath);
          if (!node || node.type !== 'file') return null;
          return { size: node.size, mtimeMs: node.mtime };
        },
      },
      uploadBaseline: {
        recordUpload: async (upload) => {
          journal.upsert({
            path: upload.path,
            type: 'file',
            remoteFileId: upload.fileId || null,
            size: upload.size,
            remoteMtimeMs: upload.mtimeMs,
            localFileId: null,
            lastUsn: journal.lastUsn,
            localMtimeMs: upload.mtimeMs,
            pinState: 'unspecified',
            hydrated: true,
            inSync: true,
            lastError: null,
            conflictOrigin: null,
          });
          await journal.save();
        },
      },
      log: this._cfg.log,
    });
    this._running = true;
    this._syncJobs = new SyncJobService({
      getSnapshot: (request, dryRun) => this._buildSyncPlannerSnapshot(request, dryRun === true),
      uploadLocal: (relPath, kind, expectedIndexVersion) => this._dispatchSyncJobUpload(relPath, kind, expectedIndexVersion),
      hasPendingLocalUpload: (relPath) => this._lifecycle?.hasPendingPath(joinSyncRoot(this._cfg.syncRootPath, relPath)) === true,
      retryLocalUpload: async (relPath) => ({
        ok: await (this._lifecycle?.retryPendingPath(joinSyncRoot(this._cfg.syncRootPath, relPath)) ?? Promise.resolve(false)),
        error: 'lifecycle-retry-not-completed',
      }),
      getPlaceholder: (relPath) => this.getPlaceholderMetadata(relPath),
      hydratePlaceholder: (relPath) => this._hydrateSyncJobPlaceholder(relPath, send),
      getUploadProgress: (relPath) => this._getSyncJobUploadProgress(relPath),
      getMaxConcurrent: () => clampTransfers(this._engine.config?.transfersSimultaneas),
      isSyncPaused: () => this._engine.config?.syncPaused === true,
      onFolderItemOutcome: (itemPath, token) => {
        const coordinator = this._engine.syncCoordinator;
        const chave = coordinator.folderChaveForPath(itemPath);
        if (token === null) coordinator.clearFolderError(chave);
        else coordinator.recordFolderToken(chave, token);
      },
    });
    this._cfg.log('CfApi ativo: observando TeleVault.');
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

    // Every finished upload/download asks for a cache re-evaluation. The server
    // debounces it; here we only run the evictor.
    server.setCacheReclaimHook?.((reason: 'upload' | 'download') => {
      void this._reclaimCache(reason).catch((err: unknown) => {
        this._cfg.log('Falha ao liberar espaço em disco:', err instanceof Error ? err.message : String(err));
      });
    });

    // Run placeholder population, boot discovery, and Explorer integration asynchronously so start() and IPC estado never block.
    void manager.createPlaceholdersFromIndex().catch((err) => {
      this._cfg.log('createPlaceholdersFromIndex falhou:', err instanceof Error ? err.message : String(err));
    });
    const iconPath = resolveIconPath();
    const dllPath = resolveShellExtDllPath();
    const thumbnailService = new ThumbnailService({
      getIndexNode: (indexPath) => this._engine.index.get(indexPath),
      getTelegram: () => this._engine.tg,
      getLocalPath: (relPath) => resolveLocalThumbnailPath(this._cfg.syncRootPath, relPath),
      isPlaceholder: (relPath) => this.isPlaceholder(relPath),
    });
    const shellSocket = new ShellSocketServer({
      syncRootPath: this._cfg.syncRootPath,
      getState: async (relPath) => {
        const entry = journal.get(relPath);
        const visualState = folderStatus.getFileState(relPath);
        const status = visualState === 'error' || visualState === 'conflict' ||
          visualState === 'syncing' || visualState === 'pending'
          ? visualState
          : entry?.inSync === true ? 'synced' : 'pending';
        return {
          status,
          inSync: status === 'synced',
        };
      },
      getThumbnail: async (relPath, _size) => {
        const result = await thumbnailService.get(relPath);
        if (!result.ok || !result.dataUrl) {
          return { ok: false, reason: result.reason ?? 'not-cached' };
        }
        const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(result.dataUrl);
        if (!match) return { ok: false, reason: 'unsupported' };
        return { ok: true, mime: match[1], dataBase64: match[2] };
      },
      invokeCommand: createShellCommandHandler({
        performFileAction: (action, relPath) => this.performFileAction(action, relPath),
        forwardLifecycleEvent: (event) => this._forwardLifecycleEvent(event),
        classifyItem: (relPath) => classifyContextItem(this._cfg.syncRootPath, normalizeContextPath(relPath), this._engine.index),
        syncFolder: (relPath) => this.syncDriveScope(relPath),
        openInApp: async (relPath) => { await this._cfg.onOpenInApp?.(relPath); },
      }),
    });
    this._shellSocket = shellSocket;
    void shellSocket.start().catch((err) => {
      this._cfg.log('ShellSocketServer.start falhou:', err instanceof Error ? err.message : String(err));
    });
    void registerShellExtensionIfPresent({
      dllPath,
      enableOverlays: true,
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

  async previewDriveSync(request: SyncPlanRequest): Promise<SyncJobPreviewResult> {
    if (!this._running || !this._syncJobs) throw new Error('Serviço de jobs CFAPI indisponível.');
    return this._syncJobs.preview(request);
  }

  async previewDriveSyncDryRun(request: SyncPlanRequest): Promise<SyncJobDryRunResult> {
    if (!this._running || !this._syncJobs) throw new Error('Serviço de jobs CFAPI indisponível.');
    return this._syncJobs.previewDryRun(request);
  }

  async startDriveSyncJob(planId: string, planRevision: number): Promise<SyncJobStartResult> {
    if (!this._running || !this._syncJobs) throw new Error('Serviço de jobs CFAPI indisponível.');
    return this._syncJobs.start(planId, planRevision);
  }

  /**
   * Executes a bidirectional, selected-scope synchronization for a folder.
   * Downloads create placeholders only; hydration remains an explicit user action.
   */
  async syncDriveScope(rawPath: string): Promise<{
    ok: boolean;
    action: 'syncFolder';
    path: string;
    directions: Array<{ direction: 'local-to-cloud' | 'cloud-to-local'; state: string; eligibleItems: number; finishedItems: number; conflicts: number; errors: number }>;
  }> {
    const relPath = normalizeContextPath(rawPath);
    return this._contextPathLock.run(relPath, async () => {
    if (classifyContextItem(this._cfg.syncRootPath, relPath, this._engine.index) !== 'dir') {
      throw new Error('A sincronizacao por escopo requer uma pasta valida.');
    }
    const scope: SyncPlanRequest['scope'] = { kind: 'selected', paths: [relPath] };
    const directions: Array<{ direction: 'local-to-cloud' | 'cloud-to-local'; state: string; eligibleItems: number; finishedItems: number; conflicts: number; errors: number }> = [];

    for (const direction of ['local-to-cloud', 'cloud-to-local'] as const) {
      const preview = await this.previewDriveSync({ direction, scope, hydrate: false });
      if (preview.status !== 'ready') {
        directions.push({ direction, state: 'busy', eligibleItems: 0, finishedItems: 0, conflicts: 0, errors: 0 });
        return { ok: false, action: 'syncFolder', path: relPath, directions };
      }

      const conflicts = preview.plan.items.filter((item) => ['conflict', 'skipped-unknown', 'vanished'].includes(item.status)).length;
      if (preview.eligibleItems === 0) {
        directions.push({
          direction,
          state: conflicts > 0 ? 'partial' : 'completed',
          eligibleItems: 0,
          finishedItems: 0,
          conflicts,
          errors: 0,
        });
        continue;
      }

      const started = await this.startDriveSyncJob(preview.planId, preview.planRevision);
      if (started.status !== 'started') {
        directions.push({
          direction,
          state: started.status,
          eligibleItems: preview.eligibleItems,
          finishedItems: 0,
          conflicts,
          errors: started.status === 'failed' ? 1 : 0,
        });
        return { ok: false, action: 'syncFolder', path: relPath, directions };
      }

      let snapshot = this.getDriveSyncJob(started.jobId);
      while (snapshot && !['cancelled', 'completed', 'partial', 'failed'].includes(snapshot.state)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        snapshot = this.getDriveSyncJob(started.jobId);
      }
      if (!snapshot) {
        directions.push({ direction, state: 'failed', eligibleItems: preview.eligibleItems, finishedItems: 0, conflicts, errors: 1 });
        return { ok: false, action: 'syncFolder', path: relPath, directions };
      }
      const itemConflicts = snapshot.items.filter((item) => ['conflict', 'skipped-unknown', 'vanished', 'hydrate-explicit-only'].includes(item.state)).length;
      const errors = snapshot.items.filter((item) => item.state === 'failed').length + (snapshot.state === 'failed' ? 1 : 0);
      directions.push({
        direction,
        state: snapshot.state,
        eligibleItems: preview.eligibleItems,
        finishedItems: snapshot.finishedItems,
        conflicts: itemConflicts,
        errors,
      });
      if (snapshot.state === 'cancelled' || snapshot.state === 'failed') {
        return { ok: false, action: 'syncFolder', path: relPath, directions };
      }
    }

    return {
      ok: directions.every((item) => item.state === 'completed'),
      action: 'syncFolder',
      path: relPath,
      directions,
    };
    });
  }

  async deleteDriveItem(
    rawPath: string,
    deleteRemote: () => Promise<void>,
  ): Promise<{ ok: boolean; action: 'deleteItem'; path: string; itemType: 'file' | 'dir'; deletedCount: number; retainedLocalCount: number }> {
    const relPath = normalizeContextPath(rawPath);
    return this._contextPathLock.run(relPath, async () => {
      if (!this._running || !this._manager || !this._journal || !this._reconciler) {
        throw new Error('Runtime CFAPI nao esta pronto para reconciliar exclusao.');
      }
      const itemType = classifyContextItem(this._cfg.syncRootPath, relPath, this._engine.index);
      const indexPath = `/${relPath}`;
      const before = this._engine.index.allNodes().filter((node) =>
        node.path === indexPath || node.path.startsWith(`${indexPath}/`),
      );
      if (before.length === 0) throw new Error('Item nao encontrado no indice CFAPI.');

      await deleteRemote();
      try {
        await this._reconciler.reconcile(buildRemoteEntriesFromIndex(this._engine.index));
      } catch {
        throw new Error('Item removido do cofre, mas a limpeza dos placeholders locais falhou.');
      }
      const retainedLocalCount = this._journal.list().filter((entry) =>
        entry.path === relPath || entry.path.startsWith(`${relPath}/`),
      ).length;
      return {
        ok: retainedLocalCount === 0,
        action: 'deleteItem',
        path: relPath,
        itemType,
        deletedCount: before.length,
        retainedLocalCount,
      };
    });
  }

  getDriveSyncJob(jobId: string): SyncJobSnapshot | null {
    return this._syncJobs?.getStatus(jobId) ?? null;
  }

  cancelDriveSyncJob(jobId: string): SyncJobSnapshot | null {
    return this._syncJobs?.cancel(jobId) ?? null;
  }

  getFileVisualState(relPath: string): string | null {
    return this._folderStatus?.getFileState(relPath) ?? null;
  }

  getFolderVisualState(folderPath: string): string | null {
    return this._folderStatus?.getFolderState(folderPath) ?? null;
  }

  async getPlaceholderMetadata(relPath: string): Promise<SyncMetadataProbe | null> {
    const manager = this._manager;
    if (!this._running || !manager) return null;
    const cleanPath = normalizeRelPath(relPath);
    if (!cleanPath) return null;
    try {
      const info = await manager.sendCommand({ action: 'getPlaceholderInfo', path: cleanPath }) as {
        exists?: unknown; isPlaceholder?: unknown; hydrated?: unknown; inSync?: unknown;
      } | null;
      if (!info || typeof info !== 'object') return null;
      const probe: { path: string; exists?: boolean; isPlaceholder?: boolean; hydrated?: boolean; inSync?: boolean } = { path: cleanPath };
      if (typeof info.exists === 'boolean') probe.exists = info.exists;
      if (typeof info.isPlaceholder === 'boolean') probe.isPlaceholder = info.isPlaceholder;
      if (typeof info.hydrated === 'boolean') probe.hydrated = info.hydrated;
      if (typeof info.inSync === 'boolean') probe.inSync = info.inSync;
      return probe;
    } catch {
      return null;
    }
  }

  async isPlaceholder(relPath: string): Promise<boolean | null> {
    const info = await this.getPlaceholderMetadata(relPath);
    return info?.exists === true && typeof info.isPlaceholder === 'boolean' ? info.isPlaceholder : null;
  }

  private async _fetchSyncJobRemoteIndexSnapshot(): Promise<{ nodes: IndexNode[]; msgId: number }> {
    const tg = this._engine.tg;
    const key = this._engine._masterKey;
    if (!tg?.peer || !key || this._engine.vaultStatus() !== 'desbloqueado') {
      throw new Error('Telegram e cofre desbloqueado são necessários para validar o índice remoto.');
    }
    const cache = this._remoteSyncIndexCache;
    const cacheMatchesPeer = cache?.tg === tg && cache.peer === tg.peer;
    const knownMsgId = cacheMatchesPeer ? cache.msgId : this._engine.config.lastBackupMsgId;
    // findLatestIndex is read-only; unlike buscarMudancas(), this path never applies
    // or persists the remote snapshot into the user's local IndexStore/base/config.
    const remote = await tg.findLatestIndex(knownMsgId, key);
    if (!remote) {
      if (knownMsgId) throw new Error('Índice remoto previamente conhecido não foi encontrado; falha fechada.');
      const empty = { nodes: [], msgId: 0 };
      this._remoteSyncIndexCache = null;
      return empty;
    }
    if (remote.locked) throw new Error('Índice remoto bloqueado; sincronização não planejada.');
    let nodes: IndexNode[];
    if (remote.same) {
      if (!Number.isSafeInteger(remote.msgId) || remote.msgId <= 0) throw new Error('Resposta same do índice remoto inválida.');
      if (cacheMatchesPeer && cache?.msgId === remote.msgId) {
        nodes = cache.nodes;
      } else {
        const base: IndexJson | null = this._engine.syncCoordinator.readBase();
        if (!base || !Array.isArray(base.nodes)) {
          throw new Error('Snapshot remoto não está em memória e o índice base local não está disponível.');
        }
        nodes = base.nodes;
      }
      this._remoteSyncIndexCache = { tg, peer: tg.peer, msgId: remote.msgId, nodes };
      return { nodes, msgId: remote.msgId };
    }
    if (!Number.isSafeInteger(remote.msgId) || remote.msgId <= 0 || !remote.data || !Array.isArray(remote.data.nodes)) {
      throw new Error('Snapshot recente do índice remoto é inválido; sincronização não planejada.');
    }
    nodes = remote.data.nodes;
    this._remoteSyncIndexCache = { tg, peer: tg.peer, msgId: remote.msgId, nodes };
    return { nodes, msgId: remote.msgId };
  }

  private async _buildSyncPlannerSnapshot(request: SyncPlanRequest, dryRun = false): Promise<SyncPlannerSnapshot> {
    const lifecycle = this._lifecycle;
    const manager = this._manager;
    if (!this._running || this._starting || this._bootDiscoveryPromise || !manager || (!dryRun && !lifecycle)) throw new SyncJobBusyError();
    const remoteIndex = await this._fetchSyncJobRemoteIndexSnapshot();

    const scanWork = () => scanDiskEntries(
      this._cfg.syncRootPath,
      (command) => manager.sendCommand(command),
    );
    let scanEntries: Awaited<ReturnType<typeof scanDiskEntries>>;
    if (dryRun) {
      // Do not enter lifecycle's exclusive-scan/deferred-event path for a dry run.
      scanEntries = await scanWork();
    } else {
      const scanResult = await lifecycle!.runExclusiveScan(scanWork);
      if (!scanResult.acquired) throw new SyncJobBusyError();
      scanEntries = scanResult.value;
    }

    const indexNodes = remoteIndex.nodes;
    const remoteEntries: SyncSnapshotEntry[] = indexNodes.map(indexNodeEntry);

    const localEntries: SyncSnapshotEntry[] = scanEntries.map((entry) => diskEntryToSnapshotEntry({
      path: entry.path,
      type: entry.type,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      metadataKnown: entry.placeholderKnown === true,
    }));
    const localIndexEntries: SyncSnapshotEntry[] = this._engine.index.allNodes().map(localIndexEntryFromNode);
    const probesByPath = new Map<string, SyncMetadataProbe>();
    for (const entry of scanEntries) {
      const probe: SyncMetadataProbe = {
        path: entry.path,
        ...(entry.placeholderKnown === true ? { exists: true } : {}),
        ...(typeof entry.isPlaceholder === 'boolean' ? { isPlaceholder: entry.isPlaceholder } : {}),
        ...(entry.placeholderKnown === true ? { hydrated: entry.hydrated } : {}),
      };
      probesByPath.set(entry.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase(), probe);
    }

    const baseEntries: SyncSnapshotEntry[] = (this._journal?.list() || [])
      .filter((entry) => entry.inSync && entry.type === 'file')
      .map((entry) => ({
        path: entry.path,
        type: 'file',
        exists: true,
        size: entry.size,
        mtimeMs: entry.remoteMtimeMs,
        fileId: entry.remoteFileId || undefined,
        localBase: { size: entry.size, mtimeMs: entry.localMtimeMs },
        remoteBase: { size: entry.size, mtimeMs: entry.remoteMtimeMs },
      }));

    const initialSnapshot: SyncPlannerSnapshot = {
      syncRootPath: this._cfg.syncRootPath,
      indexRevision: this._engine.index.revision() + remoteIndex.msgId,
      remoteEntries,
      localEntries,
      localIndexEntries,
      baseEntries,
      probes: [...probesByPath.values()],
      // The bundled sidecar uses CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE; until it has
      // an atomic no-overwrite create operation, absent cloud paths are blocked.
      placeholderCreateAtomic: false,
    };
    // Planner validation/expansion happens before any additional sidecar query, so
    // untrusted selected paths are rejected without being sent to the sidecar.
    const initialPlan = createSyncPlan(initialSnapshot, request);
    const remoteByPath = new Map(indexNodes.map((node) => [
      normalizeRelPath(node.path).toLowerCase(),
      node,
    ]));
    const probePaths = new Set<string>();
    for (const item of initialPlan.items) {
      const key = item.path.toLowerCase();
      const currentProbe = probesByPath.get(key);
      if (!currentProbe || typeof currentProbe.exists !== 'boolean' || typeof currentProbe.isPlaceholder !== 'boolean') {
        probePaths.add(item.path);
      }
      const remoteNode = remoteByPath.get(key);
      if (remoteNode?.type === 'file') {
        const segments = item.path.split('/');
        for (let count = 1; count < segments.length; count++) {
          const parent = segments.slice(0, count).join('/');
          const parentProbe = probesByPath.get(parent.toLowerCase());
          if (!parentProbe || typeof parentProbe.exists !== 'boolean' || typeof parentProbe.isPlaceholder !== 'boolean') probePaths.add(parent);
        }
      }
    }
    const requestedProbePaths = [...probePaths];
    let nextProbe = 0;
    await Promise.all(Array.from({ length: Math.min(8, requestedProbePaths.length) }, async () => {
      while (nextProbe < requestedProbePaths.length) {
        const relPath = requestedProbePaths[nextProbe++];
        const key = relPath.toLowerCase();
        const value = await this.getPlaceholderMetadata(relPath);
        probesByPath.set(key, value ?? { path: relPath });
      }
    }));

    const probes = [...probesByPath.values()].map((probe): SyncMetadataProbe => {
      let parentChainKnown = true;
      const segments = probe.path.split('/').filter(Boolean);
      for (let count = 1; count < segments.length; count++) {
        const parent = segments.slice(0, count).join('/');
        const parentNode = remoteByPath.get(parent.toLowerCase());
        const parentProbe = probesByPath.get(parent.toLowerCase());
        if (parentNode?.type !== 'dir' || !parentProbe
          || typeof parentProbe.exists !== 'boolean' || typeof parentProbe.isPlaceholder !== 'boolean'
          || (parentProbe.exists === false && parentProbe.isPlaceholder !== false)) {
          parentChainKnown = false;
          break;
        }
      }
      return { ...probe, parentChainKnown };
    });
    return { ...initialSnapshot, probes };
  }

  private async _dispatchSyncJobUpload(
    relPath: string,
    kind: Extract<LocalEventKind, 'create' | 'change'>,
    expectedIndexVersion: string | null,
  ): Promise<{ ok: boolean; error?: string; conflict?: boolean }> {
    const lifecycle = this._lifecycle;
    if (!this._running || !lifecycle) return { ok: false, error: 'lifecycle-unavailable' };
    const probe = await this.getPlaceholderMetadata(relPath);
    if (!probe || probe.exists !== true || probe.isPlaceholder !== false) {
      return { ok: false, error: probe?.exists === false ? 'local-path-vanished' : 'ordinary-local-metadata-unconfirmed' };
    }
    const accepted = await lifecycle.handlePeriodicEvent({
      kind,
      path: joinSyncRoot(this._cfg.syncRootPath, relPath),
      isPlaceholder: false,
      expectedIndexVersion,
      at: Date.now(),
    });
    if (accepted) return { ok: true };
    const absolutePath = joinSyncRoot(this._cfg.syncRootPath, relPath);
    if (lifecycle.consumeIndexVersionConflict(absolutePath)) {
      return { ok: false, conflict: true, error: 'remote-version-conflict-at-put-commit' };
    }
    return { ok: false, error: lifecycle.hasPendingPath(absolutePath) ? 'upload-pending-retry' : 'lifecycle-busy-or-rejected' };
  }

  private async _hydrateSyncJobPlaceholder(relPath: string, send: SidecarSender): Promise<void> {
    const cleanPath = normalizeRelPath(relPath);
    const probe = await this.getPlaceholderMetadata(cleanPath);
    if (!probe || probe.exists !== true || probe.isPlaceholder !== true || probe.hydrated !== false) {
      throw new Error('placeholder-hydration-precondition-unconfirmed');
    }
    await send({ action: 'hydratePlaceholder', path: cleanPath });
    this._folderStatus?.setFileState(cleanPath, 'pinned');
  }

  private async _getSyncJobUploadProgress(relPath: string): Promise<{ fraction: number } | null> {
    const server = this._engine.server as unknown as { active?: Map<string, { path?: string; type?: string; done?: number; total?: number }> } | null;
    if (!server?.active) return null;
    const key = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    let fraction: number | null = null;
    for (const transfer of server.active.values()) {
      const pathKey = String(transfer.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
      if (pathKey !== key || !['recebendo', 'enviando'].includes(String(transfer.type))) continue;
      const total = Number(transfer.total) || 0;
      if (total <= 0) continue;
      const current = Math.max(0, Math.min(1, (Number(transfer.done) || 0) / total));
      fraction = fraction === null ? current : Math.max(fraction, current);
    }
    return fraction === null ? null : { fraction };
  }

  setVaultLocked(locked: boolean): void {
    this._shellSocket?.setVaultLocked(locked);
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

  /**
   * Post-transfer cache reclaim: dehydrate whatever no longer fits the budget.
   * Never deletes; a dehydrated file stays visible and returns from the cloud on
   * open. Errors are logged, never thrown into the transfer path.
   * Single-flight (F2): the disk-allocation walk is O(n) with a per-file RPC,
   * so concurrent evaluations join the in-flight one instead of running
   * parallel walks that starve the sidecar timeout.
   */
  private _reclaimCache(reason: 'upload' | 'download'): Promise<void> {
    if (this._reclaimInFlight) return this._reclaimInFlight;
    const work = this._runReclaim(reason);
    this._reclaimInFlight = work.finally(() => { this._reclaimInFlight = null; });
    return this._reclaimInFlight;
  }

  private async _runReclaim(reason: 'upload' | 'download'): Promise<void> {
    const manager = this._manager;
    const journal = this._journal;
    const evictor = this._cacheEvictor;
    if (!manager || !journal || !evictor) return;
    const send = (cmd: Record<string, unknown>) => manager.sendCommand(cmd);
    const entries = await collectEvictableEntries(this._cfg.syncRootPath, journal, send, this._cfg.log);
    const evicted = await evictor.evictIfNeeded(entries);
    if (evicted.length) {
      this._cfg.log(
        `[cache] ${reason}: ${evicted.length} arquivo(s) desidratado(s) para respeitar ${this._engine.config?.cacheSizeGB ?? 10} GB.`,
      );
      for (const relPath of evicted) this._folderStatus?.setFileState(relPath, 'online-only');
      this._cfg.onStateChange?.();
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

  /**
   * Materializes placeholders for a file uploaded directly via WebDAV (e.g.
   * local-sync under `/Computadores/...`), updates the sidecar directory
   * snapshot, and coalesces `notifyShellItem` so Explorer displays it immediately.
   */
  onRemotePathUpdated(remotePath: string): void {
    if (!this._running || !this._manager) return;
    const relPath = normalizeRelPath(remotePath);
    if (!relPath) return;
    const key = relPath.toLowerCase();
    if (this._inFlightRemoteSyncs.has(key)) return;
    const task = this._syncRemotePathToExplorer(relPath)
      .catch((err: unknown) => {
        this._cfg.log('CfApi: falha ao refletir upload remoto no Explorer:', relPath, err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (this._inFlightRemoteSyncs.get(key) === task) {
          this._inFlightRemoteSyncs.delete(key);
        }
      });
    this._inFlightRemoteSyncs.set(key, task);
  }

  private async _syncRemotePathToExplorer(relPath: string): Promise<void> {
    const manager = this._manager;
    if (!manager || !this._running) return;
    const send: SidecarSender = (cmd) => manager.sendCommand(cmd);
    const segments = relPath.split('/').filter(Boolean);
    for (let i = 1; i < segments.length; i++) {
      this._suppressedPaths?.suppress(segments.slice(0, i).join('/'));
    }
    this._suppressedPaths?.suppress(relPath);
    await ensurePlaceholderMaterialized(this._cfg.syncRootPath, relPath, this._engine.index, send);
    if (!this._running || this._manager !== manager) return;
    manager.notifyRemotePathChanged(relPath);
    for (let i = segments.length - 1; i >= 1; i--) {
      this._pendingShellNotifyDirs.add(segments.slice(0, i).join('/'));
    }
    this._pendingShellNotifyDirs.add('');
    this._scheduleShellNotify();
  }

  private _clearShellNotify(): void {
    if (this._shellNotifyTimer) {
      clearTimeout(this._shellNotifyTimer);
      this._shellNotifyTimer = null;
    }
    this._pendingShellNotifyDirs.clear();
    this._inFlightRemoteSyncs.clear();
  }

  private _scheduleShellNotify(delayMs = 150): void {
    if (this._shellNotifyTimer) return;
    this._shellNotifyTimer = setTimeout(() => {
      this._shellNotifyTimer = null;
      void this._flushShellNotify();
    }, delayMs);
    this._shellNotifyTimer.unref?.();
  }

  private async _flushShellNotify(): Promise<void> {
    const manager = this._manager;
    if (!manager || !this._running || this._pendingShellNotifyDirs.size === 0) {
      this._pendingShellNotifyDirs.clear();
      return;
    }
    const dirs = [...this._pendingShellNotifyDirs];
    this._pendingShellNotifyDirs.clear();
    for (const dir of dirs) {
      try {
        await manager.sendCommand({ action: 'notifyShellItem', path: dir, isDir: true });
      } catch (err) {
        this._cfg.log('CfApi: notifyShellItem falhou:', dir, err instanceof Error ? err.message : String(err));
      }
    }
  }

  private async _cleanup(): Promise<void> {
    this._running = false;
    this._clearShellNotify();
    const syncJobs = this._syncJobs;
    this._syncJobs = null;
    await syncJobs?.shutdown();
    await this._periodicScanner?.stop();
    this._periodicScanner = null;
    try {
      this._manager?.cancelPendingCommands('Runtime shutdown');
    } catch {
      // Shutdown is best-effort.
    }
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

  /** Wakes queued sync events after transfersSimultaneas rises. */
  notifyTransfersChanged(): void {
    this._lifecycle?.notifyConcurrencyChange();
  }

  /** Force-stops the underlying sidecar process tree when bounded shutdown times out. */
  forceStop(): void {
    this._stopRequested = true;
    this._running = false;
    this._clearShellNotify();
    this._manager?.forceKillSidecar();
    this._manager = null;
  }

  async stop(): Promise<void> {
    this._stopRequested = true;
    this._running = false;
    await this._cleanup();
    this._cfg.onStateChange?.();
  }
}
