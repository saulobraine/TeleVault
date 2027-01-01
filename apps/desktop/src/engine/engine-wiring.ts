'use strict';
// Composition root: builds the Engine's collaborator instances and logger.
import { clampTransfers, type Tuning } from '../tuning';
import type { Engine } from '../engine';
import { VaultManager } from './vault-manager';
import { IndexSyncCoordinator } from './index-sync-coordinator';
import type { CoordinatorFolders, CoordinatorServer } from './index-sync-coordinator';
import { IntegrityChecker } from './integrity-checker';
import { OptionsManager } from './options-manager';
import { syncPartCheckpointWiring } from './part-checkpoint-wiring';
import { LocalRootStore, normalizeStoredLocalRoots } from '../local-sync/folder-store';
import { WebDavLocalSyncRemoteClient } from '../local-sync/remote-client';
import { LocalFolderSyncManager } from '../local-sync/manager';

/** Builds the vault lifecycle manager bound to an Engine. */
export function createVaultManager(engine: Engine): VaultManager {
  return new VaultManager({
    index: engine.index,
    canRememberKey: engine.canRememberKey,
    getConfig: () => engine.config,
    setConfig: (cfg) => { engine.config = cfg; },
    saveConfig: (cfg) => engine.saveConfig(cfg),
    log: engine.log,
    emit: () => engine._emit(),
    audit: (type, detail, meta) => engine._recordAudit(type, detail, meta),
    backupNow: () => engine.backupNow(),
    hasPeer: () => !!(engine.tg && engine.tg.peer),
    hasActiveTransfers: () => !!(engine.server && engine.server.active && engine.server.active.size > 0),
    writeBaseIndex: (data) => engine.syncCoordinator.writeBase(data),
    triggerAutoMount: () => engine._triggerAutoMount(),
    getVaultState: () => {
      const status = engine.vaultStatus();
      return {
        status,
        configured: status !== 'sem-cofre',
        unlocked: status === 'desbloqueado',
        remembered: Boolean(engine.config.masterKey),
        canRemember: engine.canRememberKey,
        remoteLocked: Boolean(engine._remoteLockedIndex),
      };
    },
    onPostUnlock: async () => {
      syncPartCheckpointWiring(engine);
      if (engine.status === 'conectado' && engine.onLoggedIn) { await engine.onLoggedIn(); return; }
      await engine._triggerAutoMount();
    },
    onUnlockedConnected: () => {
      if (engine.status === 'conectado' && engine.onLoggedIn) engine.onLoggedIn();
    },
    onLockUnmount: async () => {
      syncPartCheckpointWiring(engine);
      await engine.localSync?.stop().catch(() => {});
      if (engine._isNativeMounted() || engine._isNativeStarting()) {
        await engine._nativeMount?.stop().catch(() => {});
        engine._resetMountedStatus();
        engine._emit();
      }
      if (engine.mounter.letter) {
        await engine.unmount().catch(() => {});
      }
    },
  });
}

/** Builds the index sync coordinator bound to an Engine. */
export function createSyncCoordinator(engine: Engine): IndexSyncCoordinator {
  return new IndexSyncCoordinator({
    dataDir: engine.dataDir,
    index: engine.index,
    pastas: engine.pastas,
    getConfig: () => engine.config,
    saveConfig: (cfg) => engine.saveConfig(cfg),
    getTg: () => engine.tg,
    getServer: () => engine.server,
    getMasterKey: () => engine._masterKey,
    setRemoteLockedIndex: (remote) => {
      engine._remoteLockedIndex = remote && remote.rawBuf
        ? { msgId: remote.msgId, rawBuf: remote.rawBuf, kdf: remote.kdf }
        : null;
    },
    isStopping: () => engine._parando,
    serial: (fn) => engine._serial(fn),
    log: engine.log,
    emit: () => engine._emit(),
    audit: (type, detail, meta) => engine._recordAudit(type, detail, meta),
  });
}

function applyTuningToTelegram(tg: Engine['tg'], tuning: Tuning): void {
  if (!tg) return;
  tg.tuning = tuning;
  tg._uploadByteBucket?.setLimitKibPerSec(tuning.uploadLimitKibPerSec);
  tg._mediaPool?.setUploadLimitKibPerSec?.(tuning.uploadLimitKibPerSec);
  tg._downloadLimiter?.setByteLimitKibPerSec?.(tuning.downloadLimitKibPerSec);
  tg._downloadLimiter?.setMaxConcurrency?.(tuning.readParallelism);
}

/** Builds the runtime options manager bound to an Engine. */
export function createOptionsManager(engine: Engine): OptionsManager {
  return new OptionsManager({
    dataDir: engine.dataDir,
    getConfig: () => engine.config,
    saveConfig: (cfg) => engine.saveConfig(cfg),
    getServer: () => engine.server,
    getMounter: () => engine.mounter,
    isNativeMounted: () => engine._isNativeMounted(),
    setNativeSyncRootPath: (syncRootPath: string) => engine._nativeMount?.setSyncRootPath?.(syncRootPath),
    getStatus: () => engine.status,
    getVaultStatus: () => engine.vaultStatus(),
    hasApi: () => Boolean(engine._api()),
    setMiniaturas: (enabled) => engine.setMiniaturas(enabled),
    setReceberPreRelease: (enabled) => { void engine.setReceberPreRelease(enabled); },
    setAtualizacaoAutomatica: (enabled) => engine.setAtualizacaoAutomatica(enabled),
    setTuning: (tuning) => applyTuningToTelegram(engine.tg, tuning),
    setBotTokens: (tokens) => engine.setBotTokens(tokens),
    setBots: (bots) => engine.setBots(bots),
    getBotPoolStatus: () => engine.tg?._botPool?.getStatusSnapshot?.() ?? [],
    onTransfersChange: () => {
      engine.vfsDrainer.notifyConcurrencyChange();
      engine.localSync?.notifyConcurrencyChange();
      engine._onTransfersChanged?.();
    },
    mount: (letter) => engine.mount(letter),
    unmount: () => engine.unmount(),
    startServer: () => engine._startServer(),
    emit: () => engine._emit(),
    log: engine.log,
  });
}

/** Creates the bounded in-memory logger used across the Engine. */
export function createLogger(engine: Engine, externalLog?: (line: string) => void): (...args: unknown[]) => void {
  return (...args: unknown[]) => {
    const text = args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    const line = `[${new Date().toLocaleTimeString('pt-BR')}] ${text}`;
    engine.logLines.push(line);
    if (engine.logLines.length > 1000) engine.logLines.shift();
    if (externalLog) externalLog(line);
    engine._emit();
  };
}

const MB = 1024 * 1024;

/** Logs process memory metrics periodically (unref'd so it never blocks shutdown or tests). */
export function startMemoryTelemetryLogger(
  log: (...args: unknown[]) => void,
  intervalMs = 60_000,
): () => void {
  const timer = setInterval(() => {
    const mem = process.memoryUsage();
    const fmt = (bytes: number): string => (bytes / MB).toFixed(1);
    log(
      `[mem] rss=${fmt(mem.rss)}MB heapUsed=${fmt(mem.heapUsed)}MB external=${fmt(mem.external)}MB arrayBuffers=${fmt(mem.arrayBuffers)}MB`,
    );
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Builds the external local-folder / drive sync manager bound to an Engine. */
export function createLocalSyncManager(engine: Engine): LocalFolderSyncManager {
  const getProtectedRoots = (): string[] => {
    const roots: string[] = [engine.dataDir];
    if (typeof engine.config.syncRootPath === 'string' && engine.config.syncRootPath.trim()) {
      roots.push(engine.config.syncRootPath);
    }
    if (engine._nativeMount?.syncRootPath) roots.push(engine._nativeMount.syncRootPath);
    return Array.from(new Set(roots));
  };
  const store = new LocalRootStore({
    getRoots: () => normalizeStoredLocalRoots(engine.config.localRoots),
    saveRoots: (roots) => {
      engine.config.localRoots = roots;
      engine.saveConfig(engine.config);
    },
    getProtectedRoots,
  });
  const remote = new WebDavLocalSyncRemoteClient({
    getEndpoint: () => {
      const port = Number(engine.server?.port || 0);
      if (!port) return null;
      return { port, token: String(engine.token || engine.server?.token || '') };
    },
    listIndexNodes: () => engine.index.allNodes(),
  });
  return new LocalFolderSyncManager({
    store,
    remote,
    dataDir: engine.dataDir,
    getProtectedRoots,
    isGloballyPaused: () => engine.config.syncPaused === true,
    getMaxConcurrent: () => clampTransfers(engine.config.transfersSimultaneas),
    log: engine.log,
    onStateChange: () => engine._emit(),
  });
}