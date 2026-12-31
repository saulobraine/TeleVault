import path = require('path');
import fs = require('fs');
import QRCode = require('qrcode');
import brand = require('../brand');
import { TelegramStorage } from '../telegram';
import type { FindIndexResult } from '../telegram';
import { withTimeout } from './engine-helpers';
import type { QrCancel } from './engine-types';
import type { Engine } from './engine-facade';
import { observeStartupPromise } from '../main/startup-timing';
import { syncPartCheckpointWiring } from './part-checkpoint-wiring';

export async function startQrFlow(engine: Engine): Promise<{ needPassword: boolean } | { cancelled: true }> {
  if (engine._qrCancel || engine.status === 'reconectando') return { cancelled: true };
  const cancel: QrCancel = { cancelled: false };
  engine._qrCancel = cancel;
  try {
    engine._newClient('');
    await engine.tg!.connect();
    engine.status = 'aguardando-qr';
    engine._emit();
    const res = await engine.tg!.qrLogin(async (url, expires) => {
      if (cancel.cancelled) return;
      const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
      engine.qr = { dataUrl, expires };
      engine._emit();
    }, cancel);
    engine.qr = null;
    if (res.needPassword) { engine.status = 'aguardando-senha'; engine._emit(); return res; }
    await engine._afterLogin();
    return res;
  } catch (e) {
    engine.qr = null;
    if ((e as { cancelled?: boolean }).cancelled) return { cancelled: true };
    if (engine.status === 'aguardando-qr') engine.status = 'desconectado';
    engine._emit();
    throw e;
  } finally {
    if (engine._qrCancel === cancel) engine._qrCancel = null;
  }
}

export function cancelQrFlow(engine: Engine): void {
  const cancel = engine._qrCancel;
  if (!cancel) return;
  cancel.cancelled = true;
  if (cancel.wake) cancel.wake();
  engine._qrCancel = null;
  engine.qr = null;
  if (engine.status === 'aguardando-qr') engine.status = 'desconectado';
  engine._emit();
}

export async function attemptReconnectStep(
  engine: Engine,
  attempt: number,
): Promise<'revoked' | 'stopped' | 'connected' | 'retry'> {
  try {
    engine._newClient();
    await withTimeout(engine.tg!.connect(), 25000);
    const valid = await withTimeout(engine.tg!.isSessionValid(), 25000);
    if (valid === false) {
      engine.log('O Telegram encerrou esta sessão (removida em Dispositivos?). Entre de novo.');
      engine.config.session = '';
      engine.saveConfig(engine.config);
      engine.status = 'desconectado';
      engine._emit();
      return 'revoked';
    }
    if (!engine._shouldKeepReconnecting()) return 'stopped';
    await engine._afterLogin();
    return 'connected';
  } catch (e) {
    if (!engine._shouldKeepReconnecting()) return 'stopped';
    const delaySec = Math.min(5 * (attempt + 1), 30);
    engine._semRede = true;
    engine.log(`Sem conexão com o Telegram (${(e as { errorMessage?: string }).errorMessage || (e as Error).message}). Tentando de novo em ${delaySec}s...`);
    engine._emit();
    await new Promise<void>((resolve) => { engine._wakeUp = resolve; setTimeout(resolve, delaySec * 1000); });
    return 'retry';
  } finally {
    engine._offline = engine._shouldKeepReconnecting() && engine._offline;
  }
}

export async function resumeSession(engine: Engine): Promise<boolean> {
  if (!engine._api() || !engine.config.session) {
    engine.log(`Sem login salvo (API: ${engine._api() ? 'ok' : 'falta'}, sessão: ${engine.config.session ? 'ok' : 'vazia'}). Mostrando login.`);
    engine.status = 'desconectado';
    engine._emit();
    return false;
  }
  engine.log('Entrando com o login salvo...');
  if (engine.status !== 'montado') engine.status = 'reconectando';
  engine._emit();
  void engine._triggerAutoMount().catch(() => {});
  for (let attempt = 0; engine._shouldKeepReconnecting(); attempt++) {
    const outcome = await engine._attemptReconnectStep(attempt);
    if (outcome === 'connected') return true;
    if (outcome !== 'retry') return false;
  }
  return false;
}

export function createTelegramClient(engine: Engine, session?: string): void {
  if (engine.tg) engine.tg.disconnect();
  const creds = engine._api();
  if (!creds) throw new Error('Credenciais da API do Telegram (api_id/api_hash) não configuradas.');
  engine.tg = new TelegramStorage({
    apiId: creds.apiId,
    apiHash: creds.apiHash,
    session: session === undefined ? engine.config.session : session,
    log: engine.log,
    cacheDir: path.join(engine.dataDir, 'previas'),
    publicationJournalDir: path.join(engine.dataDir, 'telegram-publications'),
  });
  void engine.tg.cleanupPersistenceArtifacts().catch((error) => {
    engine.log('[storage:cleanup] varredura adiada:', error instanceof Error ? error.message : String(error));
  });
  engine.tg.setConnectivityGate((isCancelled) => engine.connectivityMonitor.waitUntilAvailable(isCancelled));
  // Resolve through OptionsManager so legacy upload-recovery defaults are migrated and persisted before the first MTProto upload.
  engine.tg.tuning = engine.optionsManager._resolveConfigTuning(engine.config);
  engine.tg._botTokens = Array.isArray(engine.config.botTokens) ? [...engine.config.botTokens] : [];
  const configuredBots = Array.isArray(engine.config.bots) && engine.config.bots.length
    ? engine.config.bots.map((bot) => ({ ...bot, enabled: bot.enabled !== false }))
    : engine.tg._botTokens.map((token, index) => ({ id: `bot-${index + 1}`, name: `Bot ${index + 1}`, token, enabled: true }));
  engine.config.bots = configuredBots;
  engine.tg._bots = configuredBots.length ? configuredBots.map((bot) => ({ ...bot })) : undefined;
  engine.tg.onBotDisabled = (botId, reason) => {
    const bot = engine.config.bots?.find((item) => item.id === botId);
    if (!bot || bot.enabled === false) return;
    bot.enabled = false;
    bot.disabledReason = reason.replace(/\b\d{5,}:[A-Za-z0-9_-]{10,}\b/g, '[token]').slice(0, 500);
    bot.disabledAt = Date.now();
    bot.disabledSource = 'automatic';
    const runtimeBot = engine.tg?._bots?.find((item) => item.id === botId);
    if (runtimeBot) {
      runtimeBot.enabled = false;
      runtimeBot.disabledReason = bot.disabledReason;
      runtimeBot.disabledAt = bot.disabledAt;
      runtimeBot.disabledSource = 'automatic';
    }
    engine.saveConfig(engine.config);
    engine.log(`[bots] conta ${bot.name} desativada automaticamente: ${bot.disabledReason}`);
    engine._emit();
  };
  syncPartCheckpointWiring(engine);
}

export async function afterLoginFlow(engine: Engine): Promise<void> {
  engine.qr = null;
  engine.config.session = engine.tg!.sessionString();
  engine.user = await withTimeout(engine.tg!.me(), 30000);
  engine.log('Conectado como', engine.user.name || engine.user.phone);
  const ch = await withTimeout(engine.tg!.ensureChannel(engine.config.channel), 60000);
  engine.log(ch.created ? 'Canal privado criado:' : 'Usando canal:', ch.title || engine.config.channel?.title);
  engine.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || engine.config.channel?.title || brand.channelTitle };
  engine.saveConfig(engine.config);
  if (engine.server) engine.server.storage = engine.tg;
  await engine._loadIndex(ch.created);
  if (engine.status !== 'montado') engine.status = 'conectado';
  await engine._startServer();
  engine._iniciarTimers();
  engine._emit();
  if (!engine._mountPromise && engine.status !== 'montado' && !engine.onLoggedIn) {
    engine._triggerVfsDrain();
  }
  void engine._triggerAutoMount().catch(() => {});
}

export async function loadInitialIndex(engine: Engine, fresh: boolean): Promise<void> {
  const alreadyLoaded = typeof engine.index.isLoaded === 'function' && engine.index.isLoaded();
  const hasLocal = alreadyLoaded
    ? true
    : engine.index.load((stage, event, elapsedMs) => {
      engine.log(`[startup] stage=${stage} event=${event} elapsedMs=${elapsedMs.toFixed(1)}`);
    });
  if (fresh) {
    if (!hasLocal) { engine.index.saveNow(); await engine.index.flushSave(); } // P1-2: persiste antes de seguir
    return;
  }
  const key = engine._masterKey || engine._pendingRememberedKey || null;
  try {
    const remote = await observeStartupPromise(
      'index-remote-read-parse-rebuild',
      (line) => engine.log(line),
      engine.tg!.findLatestIndex(hasLocal ? engine.config.lastBackupMsgId : null, key),
      60_000,
    );
    if (remote && remote.locked && remote.rawBuf) {
      engine._remoteLockedIndex = { msgId: remote.msgId, rawBuf: remote.rawBuf, kdf: remote.kdf };
      engine.log('Índice remoto criptografado. Desbloqueie o cofre para restaurar.');
      engine._emit();
      return;
    }
    if (remote && !remote.same) await engine._applyInitialRemote(remote, hasLocal);
  } catch (e) {
    engine.log('Não consegui ler o índice do canal:', (e as Error).message);
  }
  engine.log(`Índice: ${engine.index.stats().files} arquivos, ${engine.index.stats().dirs} pastas.`);
}

export async function applyInitialRemoteIndex(engine: Engine, remote: FindIndexResult, hasLocal: boolean): Promise<void> {
  if (hasLocal) {
    engine.syncCoordinator.applyRemote(remote);
    return;
  }
  if (!remote.data) {
    engine.log('Índice remoto sem corpo; mantendo o índice local.');
    return;
  }
  engine.index.fromJSON(remote.data);
  engine.index.saveNow();
  await engine.index.flushSave(); // P1-2: indice restaurado persistido antes de avancar base/config
  engine.syncCoordinator.writeBase(remote.data);
  engine.config.lastBackupMsgId = remote.msgId;
  if (remote.data.meta?.vault) engine.config.vault = remote.data.meta.vault;
  engine.vaultManager.resolvePendingRememberedKey();
  engine.saveConfig(engine.config);
  engine.log(`Índice restaurado do Telegram (${engine.index.stats().files} arquivos).`);
}

export async function logoutSession(engine: Engine): Promise<void> {
  await engine.shutdown();
  if (engine.tg) {
    await engine.tg.connect().catch(() => {});
    await engine.tg.logout();
    await engine.tg.disconnect();
  }
  engine.vaultManager.clearKeys();
  syncPartCheckpointWiring(engine);
  engine._remoteLockedIndex = null;
  engine.config.session = '';
  engine.config.channel = null;
  engine.config.lastBackupMsgId = null;
  delete engine.config.vault;
  engine.saveConfig(engine.config);
  try { fs.rmSync(path.join(engine.dataDir, brand.localIndexFileName), { force: true }); } catch {}
  try { fs.rmSync(engine._arqBase(), { force: true }); } catch {}
  engine.index._reset();
  engine.user = null;
  engine.status = 'desconectado';
  engine._emit();
}
