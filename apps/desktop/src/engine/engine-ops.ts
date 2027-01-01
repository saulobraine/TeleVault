import path = require('path');
import brand = require('../brand');
import type { TransferEvent } from '../webdav';
import { winfspInstalled } from '../mount';
import { clampTransfers, resolveTuning, toSerializableTuning } from '../tuning';
import { isDecryptError } from './engine-helpers';
import type { TelemetrySnapshot } from './telemetry-collector';
import type { AuditEvent } from './audit-service';
import type { Engine } from './engine-facade';

export function startEngineTimers(engine: Engine): void {
  engine._pararTimers();
  engine._parando = false;
  engine._tBusca = setInterval(() => {
    if (!engine.syncCoordinator.syncPromise) engine.buscarMudancas().catch((e) => engine.log('Busca de mudanças falhou:', (e as Error).message));
  }, 60 * 1000);
  if (typeof engine._tBusca.unref === 'function') engine._tBusca.unref();
  const auto = (): void => {
    if (engine.config.syncAuto !== false && engine._syncInfo().marcadas) engine.sincronizar().catch(() => {});
  };
  engine._tSync = setInterval(auto, 15 * 60 * 1000);
  if (typeof engine._tSync.unref === 'function') engine._tSync.unref();
  if (engine.config.pastasCanais !== true) return;
  const folders = (): void => {
    if (!engine.syncCoordinator.syncPromise) engine.cicloPastas(false).catch((e) => engine.log('Pastas:', (e as { errorMessage?: string }).errorMessage || (e as Error).message));
  };
  engine._tPastas = setInterval(folders, 2 * 60 * 1000);
  if (typeof engine._tPastas.unref === 'function') engine._tPastas.unref();
}

export function stopEngineTimers(engine: Engine): void {
  engine._parando = true;
  if (engine._tBusca) clearInterval(engine._tBusca);
  if (engine._tSync) clearInterval(engine._tSync);
  if (engine._tPastas) clearInterval(engine._tPastas);
  if (engine._tActivity) clearInterval(engine._tActivity);
  engine._tActivity = null;
}

export function manageActivityTicker(engine: Engine): void {
  const active = !!(engine.server && engine.server.active && engine.server.active.size > 0);
  if (active && !engine._tActivity && !engine._parando) {
    engine._tActivity = setInterval(() => engine._tickActivity(), 1000);
    if (typeof engine._tActivity.unref === 'function') engine._tActivity.unref();
    return;
  }
  if (!active && engine._tActivity) {
    clearInterval(engine._tActivity);
    engine._tActivity = null;
  }
}

export function tickActivity(engine: Engine): void {
  if (!engine.server || !engine.server.active || engine.server.active.size === 0 || engine._parando) {
    if (engine._tActivity) clearInterval(engine._tActivity);
    engine._tActivity = null;
    return;
  }
  const now = Date.now();
  for (const item of engine.server.active.values()) {
    if (item && item._changedAt && now - (item._changedAt as number) > 3000) {
      item.speedBps = 0;
      // H6/log: 1 linha por transição p/ stalled (flag _stalledLogged evita spam por poll).
      const rec = item as { _stalledLogged?: boolean; id?: string; type?: string; paused?: boolean; manualPaused?: boolean; queued?: boolean };
      const isActiveStall = (rec.type === 'enviando' || rec.type === 'baixando') && !rec.queued && !rec.paused && !rec.manualPaused;
      if (isActiveStall && !rec._stalledLogged) {
        rec._stalledLogged = true;
        engine.log(`[engine] stalled=true uploadId=${rec.id || ''} type=${rec.type || ''} sem progresso ha ${now - (item._changedAt as number)}ms`);
      }
    } else if (item && (item as { _stalledLogged?: boolean })._stalledLogged) {
      (item as { _stalledLogged?: boolean })._stalledLogged = false;
    }
  }
  engine._emit();
}

export function recordTransferComplete(engine: Engine, item: TransferEvent | null): void {
  if (!item) return;
  if (item.direction === 'upload' && engine.server && typeof engine.server.setMaxUploads === 'function') {
    engine.server.setMaxUploads(clampTransfers(engine.config.transfersSimultaneas));
  }
  if (item.direction === 'upload' && item.path) {
    try {
      engine._nativeMount?.onRemotePathUpdated?.(item.path);
    } catch (err) {
      engine.log('CfApi: onRemotePathUpdated falhou:', item.path, err instanceof Error ? err.message : String(err));
    }
  }
  const thumb = engine.miniaturas?.atual ? String(engine.miniaturas.atual).split('/').pop() : null;
  if (item.direction === 'download' && item.name === thumb && (item.total || 0) < 8 * 1024 * 1024) return;
  engine._transferHistory.push(item);
  if (engine._transferHistory.length > 200) engine._transferHistory.splice(0, engine._transferHistory.length - 200);
  engine._emit();
}

export function recordTransferError(engine: Engine, item: (TransferEvent & { status: 'error'; error: string }) | null): void {
  if (!item) return;
  if (item.id && engine._transferHistory.some((h) => h.id === item.id && h.status === 'error')) return;
  engine._transferHistory.push(item);
  if (engine._transferHistory.length > 200) engine._transferHistory.splice(0, engine._transferHistory.length - 200);
  engine._emit();
}

export function setSimultaneousTransfers(engine: Engine, n: unknown): number {
  const next = clampTransfers(n);
  engine.config.transfersSimultaneas = next;
  const baseTuning = engine.config.tuning && typeof engine.config.tuning === 'object' ? engine.config.tuning : {};
  const resolved = resolveTuning({ ...baseTuning, transfers: next });
  engine.config.tuning = toSerializableTuning(resolved);
  if (engine.tg) engine.tg.tuning = resolved;
  if (engine.server && typeof engine.server.setMaxUploads === 'function') {
    engine.server.setMaxUploads(next);
  }
  engine.vfsDrainer.notifyConcurrencyChange();
  engine._onTransfersChanged?.();
  engine.saveConfig(engine.config);
  engine._emit();
  return next;
}

export async function syncBeforeBackup(engine: Engine, key: Buffer): Promise<boolean> {
  try {
    const remote = await engine.tg!.findLatestIndex(engine.config.lastBackupMsgId, key);
    if (remote && remote.locked) {
      engine.log('Backup abortado: o índice remoto está bloqueado e não pôde ser conferido.');
      return false;
    }
    if (remote && !remote.same && !engine.syncCoordinator.applyRemote(remote)) {
      engine.log('Backup abortado: conflitos de merge travam a publicação.');
      return false;
    }
    return true;
  } catch (e) {
    if (isDecryptError(e)) {
      engine.log('Backup abortado: erro ao decifrar o índice remoto (chave incompatível):', (e as Error).message);
      return false;
    }
    engine.log('Não consegui conferir o índice do canal:', (e as Error).message);
    return true;
  }
}

async function executeBackupPass(engine: Engine): Promise<void> {
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  engine._backupTimer = null;
  if (engine.tg) (engine.tg as { _lastIndexBackupCoalesced?: boolean })._lastIndexBackupCoalesced = false;
  // Every exit names its outcome in the daily log — a scheduled backup
  // must never vanish silently (ceiling diagnostic 04:08-04:14: ceiling
  // fired, no 'Índice salvo', no abort line, pending forgotten).
  if (!engine.tg?.peer || !engine._masterKey) {
    engine.log('Backup pulado: peer/masterKey ausentes (sem conexão ou cofre bloqueado); pendência mantida para nova tentativa.');
    return;
  }
  engine._backingUp = true;
  try {
    const epoch = engine._vaultEpoch;
    const key = engine._masterKey;
    if (!(await engine._syncBeforeBackup(key))) {
      engine.log('Backup pulado: syncBeforeBackup recusou (remoto bloqueado ou conflito de merge); pendência mantida.');
      return;
    }
    if (epoch !== engine._vaultEpoch || engine._masterKey !== key || !engine._masterKey) {
      engine.log('Backup abortado: estado do cofre mudou durante a operação.');
      return;
    }
    const oldMsgId = engine.config.lastBackupMsgId;
    const json = engine.index.toJSON();
    // backupIndex deletes the previous index message after pinning the new one.
    const newMsgId = await engine.tg!.backupIndex(json, path.join(engine.dataDir, 'temp'), key, oldMsgId, { deferPreviousDelete: true });
    if (epoch !== engine._vaultEpoch || engine._masterKey !== key || !engine._masterKey) {
      engine.log('Backup abortado após upload: estado do cofre mudou durante a publicação.');
      return;
    }
    // CAS otimista: reler o remoto apos publicar. Se outro escritor entrou
    // depois do nosso upload, mesclar o indice dele agora (proximo backup
    // publica o resultado) em vez de aceitar a sobrescrita silenciosa.
    // Single-writer continua sendo o modelo suportado: isto apenas expoe
    // a corrida e converge pelo merge, nao finge exclusividade.
    const verify = await engine.tg!.findLatestIndex(newMsgId, key).catch(() => null);
    if (epoch !== engine._vaultEpoch || engine._masterKey !== key || !engine._masterKey) {
      engine.log('Backup abortado após verificação: estado do cofre mudou durante a publicação.');
      return;
    }
    if (verify && !verify.same && verify.data) {
      engine.log('Conflito de publicação: outro escritor publicou um índice mais novo; mesclando em vez de sobrescrever.');
      engine.syncCoordinator.applyRemote(verify);
      return;
    }
    if (verify && !verify.same && verify.locked) {
      engine.log('Conflito de publicação: índice mais novo está bloqueado e não pôde ser mesclado; backup local não registrado como remoto.');
      return;
    }
    if (!verify || !verify.same || verify.msgId !== newMsgId) {
      engine.log('Publicação não confirmada: o índice recém-publicado não pôde ser relido no Telegram; checkpoint e índice anterior preservados para nova tentativa.');
      return;
    }
    engine.config.lastBackupMsgId = newMsgId;
    engine.saveConfig(engine.config);
    engine.syncCoordinator.writeBase(json);
    engine.log('Índice salvo no Telegram (rev', `${engine.index.revision()}).`);
    // A2 (Watchtower): só agora — índice publicado e confirmado — as partes
    // da versão anterior de cada arquivo podem ser apagadas no Telegram.
    // Publicação sem confirmação (verify null: releitura remota falhou ou não
    // devolveu o índice) NÃO libera a deleção; as partes seguem no journal de
    // pendência até uma publicação confirmada.
    if (!verify) {
      engine.log('Publicação não confirmada (índice não relido no canal): partes antigas seguem retidas no journal.');
      return;
    }
    try {
      await engine.server?.confirmIndexPublication?.();
    } catch (e) {
      engine.log('Não consegui liberar as partes antigas do índice publicado:', (e as Error).message);
    }
    if (oldMsgId && oldMsgId !== newMsgId) {
      try {
        await engine.tg!.deleteMessages([oldMsgId]);
      } catch (error) {
        engine.log('Índice novo confirmado, mas não foi possível remover o índice anterior:', (error as Error).message);
      }
    }
  } finally {
    engine._backingUp = false;
  }
}

export function runBackupNow(engine: Engine): Promise<void> {
  // Decoupled from engine._serial (_fila) so index backups never sit behind
  // long sync jobs. Concurrent callers coalesce via _backupDirty into at most
  // one follow-up pass after the current flight completes.
  if (engine._backupQueuePromise) {
    engine._backupDirty = true;
    return engine._backupQueuePromise;
  }
  const run = (async (): Promise<void> => {
    let lastError: unknown = null;
    let hasError = false;
    try {
      do {
        engine._backupDirty = false;
        try {
          await executeBackupPass(engine);
          hasError = false;
          lastError = null;
        } catch (error) {
          hasError = true;
          lastError = error;
          if (!engine._backupDirty) throw error;
          engine.log('Backup falhou com alteração pendente (_backupDirty=true); executando passada de acompanhamento.');
        }
      } while (engine._backupDirty);
      if (hasError) throw lastError;
    } finally {
      engine._backupQueuePromise = null;
    }
  })();
  engine._backupQueuePromise = run;
  return run;
}

export function collectEngineTelemetry(engine: Engine): TelemetrySnapshot {
  const cacheDir = engine.mounter?.cacheDir || path.join(engine.dataDir, 'cache');
  return engine.telemetryCollector.collect({
    dataDir: engine.dataDir,
    cacheDir,
    cacheSizeGB: engine.config.cacheSizeGB,
    index: engine.index,
    status: engine.status,
    tg: engine.tg,
    webdavServer: engine.server,
    isStopping: () => engine._parando,
    onChange: () => engine._emit(),
    isNativeMode: Boolean(engine._nativeMount || engine.config?.mountMode === 'cfapi' || engine.config?.modoMontagem === 'cfapi'),
    nativePendingOps: engine._nativeMount?.status?.().pendingOps ?? 0,
    isVfsDraining: engine.vfsDrainer.isDraining,
    vfsDrainingCount: engine.vfsDrainer.getRemainingCount(),
    vfsDrainingCleaned: engine.vfsDrainer.getCleanedCount(),
  });
}

export function buildEngineState(engine: Engine): Record<string, unknown> {
  const api = engine._api();
  const vs = engine.vaultStatus();
  const isLinux = process.platform !== 'win32';
  return {
    brand: {
      appName: brand.appName,
      tagline: brand.tagline,
      channelTitle: brand.channelTitle,
      volumeLabel: brand.volumeLabel,
    },
    vault: {
      status: vs,
      configured: vs !== 'sem-cofre',
      unlocked: vs === 'desbloqueado',
      remembered: !!engine.config.masterKey,
      canRemember: engine.canRememberKey,
      remoteLocked: !!engine._remoteLockedIndex,
    },
    winMaximized: !!engine.getWindowMaximized(),
    appVersion: engine.appVersion,
    updateStatus: engine._updateStatus,
    status: engine.status,
    semRede: !!engine._offline,
    connectivity: engine.connectivityMonitor.snapshot,
    user: engine.user,
    hasApi: !!api,
    apiId: api ? api.apiId : '',
    apiSource: api ? api.source : null,
    phone: engine._phone || '',
    qr: engine.qr,
    channel: engine.config.channel ? { title: engine.config.channel.title } : null,
    mounted: engine._resolveMountedState(),
    mounting: Boolean(engine._mountPromise) || engine._isNativeStarting(),
    mountMode: engine._configuredMountMode(),
    syncRootPath: String(engine.config.syncRootPath || engine._nativeMount?.syncRootPath || ''),
    letter: engine.config.letter || 'T',
    cacheSizeGB: engine.config.cacheSizeGB || 10,
    transfersSimultaneas: clampTransfers(engine.config.transfersSimultaneas),
    freeLetters: engine._letters || [],
    winfsp: isLinux ? true : winfspInstalled(),
    rclone: engine.mounter.hasRclone(),
    stats: engine.index.stats(),
    telemetry: engine._collectTelemetry(),
    audit: engine._auditMetrics(),
    integrity: engine._lastIntegrityResult,
    activity: engine._atividadeVisivel(),
    transferHistory: engine._transferHistory,
    log: engine.logLines.slice(-80),
    dataDir: engine.dataDir,
    partSizeMib: engine.optionsManager._resolveConfigTuning(engine.config).logicalPartMib,
    tuning: toSerializableTuning(engine.optionsManager._resolveConfigTuning(engine.config)),
    sync: engine._syncInfo(),
    previas: engine.tg?.previews ? engine.tg.previews.info() : null,
    miniaturas: { ...engine.miniaturas.info(), ligado: engine.config.miniaturas !== false },
  };
}

export function listAuditEvents(
  engine: Engine,
  opts: Record<string, unknown> = {},
): { events: AuditEvent[]; metrics: Record<string, unknown> } {
  return engine.auditService.listEvents({
    limit: typeof opts.limit === 'number' ? opts.limit : undefined,
    type: typeof opts.type === 'string' ? opts.type : undefined,
    query: typeof opts.query === 'string' ? opts.query : undefined,
    level: typeof opts.level === 'string' ? opts.level : undefined,
    category: typeof opts.category === 'string' ? opts.category : undefined,
    search: typeof opts.search === 'string' ? opts.search : undefined,
  });
}
