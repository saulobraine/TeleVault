import path = require('path');
import brand = require('../brand');
import type { IndexNode } from '../index-store';
import { DriveServer } from '../webdav';
import type { Mounter } from '../mount';
import { freeLetters, driveExists, chooseFreeLetter } from '../mount';
import { disablePartCheckpoint, syncPartCheckpointWiring } from './part-checkpoint-wiring';
import { clampTransfers, clampLogicalPartMib } from '../tuning';
import type { Engine } from './engine-facade';

export function resolveMountedState(engine: Engine): { letter: string; mode: string; mountPath: string } | null {
  if (engine.mounter.letter) {
    return {
      letter: engine.mounter.letter,
      mode: engine.mounter.mode || 'rclone',
      mountPath: engine.mounter.mountPath || '',
    };
  }
  if (engine._isNativeMounted()) {
    return {
      letter: '',
      mode: 'cfapi',
      mountPath: engine._nativeMount!.syncRootPath,
    };
  }
  return null;
}

export async function startDriveServer(engine: Engine): Promise<void> {
  if (engine.server) return;
  if (!engine.token) engine._ensureWebdavToken();
  const pa = engine.pastas;
  const pastasOn = (): boolean => engine.config.pastasCanais === true;
  engine.server = new DriveServer({
    index: engine.index,
    storage: engine.tg?.peer ? engine.tg : null,
    tmpDir: path.join(engine.dataDir, 'temp'),
    token: engine.token,
    log: engine.log,
    onActivity: () => { engine._gerenciarTickerAtividade(); engine._emit(); },
    onTransferComplete: (item) => engine._recordTransferComplete(item),
    onTransferError: (item) => engine._recordTransferError(item),
    getMasterKey: () => engine._masterKey,
    getVaultEpoch: () => engine._vaultEpoch,
    getPartSizeMib: () => {
      const raw = engine.config.partSizeMib ?? (engine.config.tuning as Record<string, unknown> | undefined)?.logicalPartMib;
      return clampLogicalPartMib(raw);
    },
    maxUploads: clampTransfers(engine.config.transfersSimultaneas ?? (engine.config.tuning as Record<string, unknown> | undefined)?.transfers),
    allowPartRetryPark: true,
    waitForConnectivity: (isCancelled) => engine.connectivityMonitor.waitUntilAvailable(isCancelled),
    isConnectivityAvailable: () => engine.connectivityMonitor.isAvailable,
    hooks: {
      channelFor: (p: string) => (pastasOn() ? pa.channelForPath(p) : null),
      onFolderCreated: (p: string) => { if (pastasOn()) pa.onFolderCreated(p); },
      onMoved: (a: string, b: string, c: boolean) => { if (pastasOn()) pa.onMoved(a, b, c); },
      beforeDelete: (p: string) => (pastasOn() ? pa.beforeDelete(p) : false),
      onList: (files: IndexNode[]) => { if (engine.tg?.peer) engine.tg.prewarm(files); engine.miniaturas.prioritize(files); },
    },
  });
  engine.server.cleanupTempFiles();
  await engine.server.start(engine.config.webdavPort || 48721);
  engine.log('Servidor local pronto na porta', engine.server.port);
}

export async function pickFreeLetter(candidates: string[]): Promise<string | null> {
  const busy: Record<string, boolean> = {};
  for (const candidate of candidates) {
    if (candidate) busy[candidate] = await driveExists(candidate);
  }
  const free = await freeLetters();
  return chooseFreeLetter(candidates, (l) => busy[l] === true, free);
}

export async function resolveDriveLetter(engine: Engine, letter?: string): Promise<void> {
  if (letter) {
    engine.config.letter = letter;
    engine.saveConfig(engine.config);
    return;
  }

  const normalize = (raw: unknown): string =>
    String(raw || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);

  const saved = normalize(engine.config.letter) || 'T';
  const preferred = await pickFreeLetter([saved, 'T']);
  if (preferred) {
    if (engine.config.letter !== preferred) {
      engine.config.letter = preferred;
      engine.saveConfig(engine.config);
    }
    return;
  }

  if (engine.config.letter !== saved) {
    engine.config.letter = saved;
    engine.saveConfig(engine.config);
  }
  engine.log(`Nenhuma letra livre encontrada; mantendo ${saved}: e informando ao montar.`);
}

export async function mountWithFallback(
  engine: Engine,
  mountPath: string | undefined,
): Promise<Awaited<ReturnType<Mounter['mount']>>> {
  const mountOn = (letter: string) => engine.mounter.mount({
    letter,
    mountPath,
    port: engine.server!.port,
    token: engine.token ?? undefined,
    label: brand.volumeLabel,
    cacheSizeGB: engine.config.cacheSizeGB,
    transfers: clampTransfers(engine.config.transfersSimultaneas),
    getLastActivity: () => engine.server?.lastRequestAt || 0,
  });

  const first = String(engine.config.letter || 'T');
  try {
    return await mountOn(first);
  } catch (err) {
    if (!/já está em uso|letra .*em uso/i.test(String((err as Error).message || ''))) throw err;
    const alt = (await freeLetters()).filter((l) => l !== first).pop();
    if (!alt) throw err;
    engine.log(`Letra ${first}: ficou ocupada antes de montar; tentando ${alt}:.`);
    engine.config.letter = alt;
    engine.saveConfig(engine.config);
    return mountOn(alt);
  }
}

async function startNativeMount(engine: Engine): Promise<boolean> {
  if (!engine._nativeMount) return false;
  if (engine.config.syncRootPath && engine._nativeMount.setSyncRootPath) {
    engine._nativeMount.setSyncRootPath(String(engine.config.syncRootPath));
  }
  return engine._nativeMount.start();
}

function isMountInvalidated(engine: Engine, statusBefore: string): boolean {
  return engine.vaultStatus() !== 'desbloqueado'
    || engine._parando
    || !engine.server
    || (statusBefore !== 'desconectado' && engine.status === 'desconectado');
}

const POST_MOUNT_STABILIZATION_MS = 3000;

function schedulePostMountVfsDrain(engine: Engine): void {
  const stabilizationMs = engine._postMountStabilizationMs ?? POST_MOUNT_STABILIZATION_MS;
  if (stabilizationMs <= 0) {
    engine._triggerVfsDrain();
    return;
  }
  setTimeout(() => {
    if (!engine._parando && engine.status === 'montado') {
      engine._triggerVfsDrain();
    }
  }, stabilizationMs).unref?.();
}

export async function mountDriveImpl(engine: Engine, letter?: string): Promise<unknown> {
  await engine._ensureServerForMount();
  if (engine.vaultStatus() !== 'desbloqueado') {
    throw new Error(engine.vaultStatus() === 'sem-cofre' ? 'Crie a senha mestra do cofre antes de montar a unidade.' : 'Desbloqueie o cofre antes de montar a unidade.');
  }
  syncPartCheckpointWiring(engine);
  if (engine.mounter.letter || engine._isNativeMounted()) return engine.state();

  const statusBefore = engine.status;
  if (process.platform === 'win32') {
    if (!engine._nativeMount) {
      throw new Error('Controlador nativo Cloud Files (CfApi) indisponível no Windows.');
    }
    const started = await startNativeMount(engine);
    if (isMountInvalidated(engine, statusBefore)) {
      await engine._nativeMount.stop().catch(() => {});
      throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
    }
    if (!started) {
      throw new Error('Falha ao iniciar a pasta sincronizada via Cloud Files API (CfApi) no Windows.');
    }
    engine.status = 'montado';
    engine.localSync?.start();
    engine.log(`Pasta sincronizada montada em ${engine._nativeMount.syncRootPath} (modo nativo).`);
    engine._emit();
    schedulePostMountVfsDrain(engine);
    return engine.state();
  }

  if (engine._configuredMountMode() === 'cfapi' && engine._nativeMount) {
    const started = await startNativeMount(engine);
    if (isMountInvalidated(engine, statusBefore)) {
      await engine._nativeMount.stop().catch(() => {});
      throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
    }
    if (started) {
      engine.status = 'montado';
      engine.localSync?.start();
      engine.log(`Pasta sincronizada montada em ${engine._nativeMount.syncRootPath} (modo nativo).`);
      engine._emit();
      return engine.state();
    }
  }

  await engine._resolveDriveLetter(letter);
  const cfgMount = engine.config.mountPath;
  const mountPath = typeof cfgMount === 'string' && cfgMount ? cfgMount : path.join(require('os').homedir(), brand.volumeLabel);

  const res = await mountWithFallback(engine, mountPath);
  if (isMountInvalidated(engine, statusBefore)) {
    await engine.mounter.unmount().catch(() => {});
    throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
  }
  engine.status = 'montado';
  engine.localSync?.start();
  if (res.mode === 'rclone' && engine.config.miniaturas !== false) engine.miniaturas.iniciar();
  engine.log(`Unidade ${res.letter}: montada em ${res.mountPath} (${res.mode === 'rclone' ? 'modo completo' : 'modo nativo'}).`);
  engine._emit();
  return engine.state();
}

export async function unmountDrive(engine: Engine): Promise<void> {
  engine.miniaturas.parar();
  await engine.localSync?.stop().catch(() => {});
  if (engine._mountPromise) await engine._mountPromise.catch(() => {});
  await engine._nativeMount?.stop().catch(() => {});
  if (process.platform !== 'win32' || engine.mounter.letter) {
    await engine.mounter.unmount();
  }
  engine._resetMountedStatus();
  disablePartCheckpoint(engine);
  engine.log('Unidade desmontada.');
  engine._emit();
}

export async function shutdownEngine(engine: Engine): Promise<void> {
  engine.vfsDrainer.stop();
  await engine.localSync?.stop().catch((err) => {
    engine.log('Parada do localSync no shutdown falhou:', err instanceof Error ? err.message : String(err));
  });
  engine._pararTimers();
  engine.miniaturas.parar();
  if (engine._mountPromise) await engine._mountPromise.catch((err) => {
    engine.log('Aguardando montagem no shutdown falhou:', err instanceof Error ? err.message : String(err));
  });
  await engine._nativeMount?.stop().catch((err) => {
    engine.log('Parada do mount nativo no shutdown falhou:', err instanceof Error ? err.message : String(err));
  });
  await engine.mounter.unmount().catch((err) => {
    engine.log('Desmontagem no shutdown falhou:', err instanceof Error ? err.message : String(err));
  });
  try {
    if (engine.index.revision() && engine._backupTimer) {
      clearTimeout(engine._backupTimer);
      engine._backupTimer = null;
      if (engine._backupDeadlineTimer) {
        clearTimeout(engine._backupDeadlineTimer);
        engine._backupDeadlineTimer = null;
      }
      engine._backupPendingSince = null;
      await engine.backupNow().catch((err) => {
        engine.log('Backup final no shutdown falhou:', err instanceof Error ? err.message : String(err));
      });
    }
  } finally {
    engine.stopConnectivityMonitor();
  }
  try { engine.index.saveNow(); await engine.index.flushSave(); } catch (err) {
    engine.log('Flush do índice no shutdown falhou:', err instanceof Error ? err.message : String(err));
  }
  if (engine.server) { await engine.server.close(); engine.server = null; }
  if (engine.status === 'montado') engine.status = 'conectado';
  engine.vaultManager.clearKeys();
  syncPartCheckpointWiring(engine);
}
