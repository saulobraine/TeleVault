'use strict';
// Engine facade: public API surface that delegates to ./engine/* controller modules.

/** Hard ceiling for backup deferral (see _scheduleBackup): a final save is
 * guaranteed at most this long after the first pending change, even under a
 * sparse residual trickle of changed() calls. */
export const BACKUP_MAX_DEFER_MS = 5 * 60 * 1000;

import path = require('path');
import crypto = require('crypto');
import brand = require('../brand');
import { IndexStore } from '../index-store';
import type { IndexJson, IndexPart } from '../index-store';
import { TelegramStorage } from '../telegram';
import type { FindIndexResult } from '../telegram';
import { DriveServer } from '../webdav';
import type { TransferEvent } from '../webdav';
import { Mounter, freeLetters } from '../mount';
import { clampTransfers } from '../tuning';
import { resolveApiCredentials, validateApiCredentials } from '../api-key';
import { FolderChannelSync } from '../folders/folder-channel-sync';
import { Miniaturas } from '../thumbnails';
import type { ThumbnailGenerator as MiniaturasType } from '../thumbnails';
import { AuditService } from './audit-service';
import type { AuditEvent } from './audit-service';
import { VaultManager } from './vault-manager';
import type { RemoteLockedIndex } from './vault-manager';
import { TelemetryCollector, projectVisibleActivity } from './telemetry-collector';
import { VfsDirtyDrainer } from './vfs-dirty-drainer';
import { uploadFileToDriveServer } from '../main/ipc/upload-actions';
import type { TelemetrySnapshot, VisibleActivityItem } from './telemetry-collector';
import { IndexSyncCoordinator } from './index-sync-coordinator';
import type { SyncDialogEntry } from './index-sync-coordinator';
import { IntegrityChecker } from './integrity-checker';
import { ConnectivityMonitor } from '../network/connectivity-monitor';
import { getRpcHealth } from '../telegram/rpc-logger';
import type { IntegrityResult } from './integrity-checker';
import { OptionsManager } from './options-manager';
import type { RuntimeOptions } from './options-manager';
import { createLogger, createVaultManager, createSyncCoordinator, createOptionsManager, createLocalSyncManager, startMemoryTelemetryLogger } from './engine-wiring';
import type { LocalFolderSyncManager } from '../local-sync/manager';
import { normalizePhone } from './engine-helpers';
import type { BotConfigEntry, EngineConfig, EngineOptions, EngineUser, NativeMountController, QrPayload, QrCancel, UpdateController, UpdateStatus } from './engine-types';
import {
  afterLoginFlow,
  applyInitialRemoteIndex,
  attemptReconnectStep,
  cancelQrFlow,
  createTelegramClient,
  loadInitialIndex,
  logoutSession,
  resumeSession,
  startQrFlow,
} from './engine-auth';
import {
  mountDriveImpl,
  resolveDriveLetter,
  resolveMountedState,
  shutdownEngine,
  startDriveServer,
  unmountDrive,
} from './engine-mount';
import {
  buildEngineState,
  collectEngineTelemetry,
  listAuditEvents,
  manageActivityTicker,
  recordTransferComplete,
  recordTransferError,
  runBackupNow,
  setSimultaneousTransfers,
  startEngineTimers,
  stopEngineTimers,
  syncBeforeBackup,
  tickActivity,
} from './engine-ops';

/** Core application facade. */
export class Engine {
  dataDir: string;
  config: EngineConfig;
  saveConfig: (cfg: EngineConfig) => void;
  canRememberKey: boolean;
  safeStorageProvider?: () => import('./part-checkpoint-wiring').CheckpointSafeStorage | null;
  appVersion: string;
  getWindowMaximized: () => boolean;
  onIntegrityEvent: ((result: IntegrityResult) => void) | null;
  onState: (state: Record<string, unknown>) => void;
  logLines: string[];
  log: (...args: unknown[]) => void;

  tg: TelegramStorage | null;
  server: InstanceType<typeof DriveServer> | null;
  readonly connectivityMonitor: ConnectivityMonitor;
  index: IndexStore;
  mounter: Mounter;
  _nativeMount: NativeMountController | null;
  _onTransfersChanged: (() => void) | null;
  _updateController: UpdateController | null;
  miniaturas: MiniaturasType;
  pastas: FolderChannelSync;

  auditService: AuditService;
  telemetryCollector: TelemetryCollector;
  vfsDrainer: VfsDirtyDrainer;
  integrityChecker: IntegrityChecker;
  vaultManager: VaultManager;
  syncCoordinator: IndexSyncCoordinator;
  optionsManager: OptionsManager;
  localSync: LocalFolderSyncManager;

  user: EngineUser | null;
  _mountPromise: Promise<unknown> | null;
  _autoMountPromise: Promise<void> | null;
  _resumePromise: Promise<boolean> | null;
  _indexLoadPromise: Promise<void> | null;
  _postMountStabilizationMs?: number;
  _backupTimer: ReturnType<typeof setTimeout> | null;
  /** P2 persistencia final: teto do adiamento do backup (primeira mudanca pendente). */
  _backupDeadlineTimer: ReturnType<typeof setTimeout> | null;
  _backupPendingSince: number | null;
  _backupWatchdogFired: boolean;
  _backupQueuePromise: Promise<void> | null;
  _backupDirty: boolean;
  _backupBackoffStep: number;
  _backingUp: boolean;
  _parando: boolean;
  _transferHistory: TransferEvent[];
  _lastIntegrityResult: IntegrityResult | null;
  _updateStatus: UpdateStatus;
  /** Coalescing window for _emit (named; terminal flush bypasses it). */
  _emitTimer: ReturnType<typeof setTimeout> | null = null;
  _emitPending = false;
  _lastEmitStatus: string | null = null;
  _emit(statusOverride?: string): void {
    const status = statusOverride ?? this.status;
    // Terminal flush only when the status CHANGED into terminal since the
    // last delivered emit — steady-state emits in a terminal status still
    // coalesce into the window. Delay bound is the named 150ms either way.
    if (Engine._isTerminalEmitStatus(status) && status !== this._lastEmitStatus) {
      this._flushEmit();
      return;
    }
    if (this._emitTimer) { this._emitPending = true; return; }
    // Leading edge NOW, window armed BEFORE the emit: followers arriving
    // during onState (reentrant progress) coalesce instead of recursing.
    this._emitPending = false;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      if (this._emitPending) this._flushEmit();
    }, 150);
    this._lastEmitStatus = this.status;
    this.onState?.(this.state());
    if (typeof this._emitTimer.unref === 'function') this._emitTimer.unref();
  }
  private _flushEmit(): void {
    if (this._emitTimer) { clearTimeout(this._emitTimer); this._emitTimer = null; }
    this._emitPending = false;
    this._lastEmitStatus = this.status;
    this.onState?.(this.state());
  }
  private static _isTerminalEmitStatus(status: string): boolean {
    return status === 'desconectado' || status === 'montado'
      || status === 'aguardando-codigo' || status === 'aguardando-senha'
      || status === 'aguardando-qr';
  }
  _fila: Promise<unknown>;
  _qrCancel: QrCancel | null;
  qr: QrPayload | null;
  _phone: string;
  _semRede: boolean;
  _acordar: (() => void) | null;
  _wakeUp: (() => void) | null;
  _offline: boolean;
  _tBusca: ReturnType<typeof setInterval> | null;
  _tSync: ReturnType<typeof setInterval> | null;
  _tPastas: ReturnType<typeof setInterval> | null;
  _tActivity: ReturnType<typeof setInterval> | null;
  _stopMemoryTelemetry?: () => void;
  _letters: string[];
  token = '';
  onLoggedIn: (() => void | Promise<void>) | null;
  status: string;

  get _masterKey(): Buffer | null { return this.vaultManager.masterKey; }
  set _masterKey(val: Buffer | null) { this.vaultManager.masterKey = val; }
  get _vaultEpoch(): number { return this.vaultManager.vaultEpoch; }
  set _vaultEpoch(val: number) { this.vaultManager.vaultEpoch = val; }
  get _pendingRememberedKey(): Buffer | null { return this.vaultManager.pendingRememberedKey; }
  set _pendingRememberedKey(val: Buffer | null) { this.vaultManager.pendingRememberedKey = val; }
  get _remoteLockedIndex(): RemoteLockedIndex | null { return this.vaultManager.remoteLockedIndex; }
  set _remoteLockedIndex(val: RemoteLockedIndex | null) { this.vaultManager.remoteLockedIndex = val; }

  constructor(options: EngineOptions) {
    this.dataDir = options.dataDir;
    this.config = options.config || {};
    this.saveConfig = options.saveConfig || (() => {});
    this._ensureWebdavToken();
    this.canRememberKey = !!options.canRememberKey;
    this.safeStorageProvider = options.safeStorageProvider;
    this.appVersion = options.appVersion || brand.appVersion;
    this.getWindowMaximized = typeof options.getWindowMaximized === 'function' ? options.getWindowMaximized : () => false;
    this.onIntegrityEvent = typeof options.onIntegrityEvent === 'function' ? options.onIntegrityEvent : null;
    this.onState = options.onState || (() => {});
    this.logLines = [];
    this.log = createLogger(this, options.log);
    this._stopMemoryTelemetry = startMemoryTelemetryLogger(this.log);
    this.connectivityMonitor = new ConnectivityMonitor({
      log: this.log,
      hasRecentTransportActivity: () => {
        const client = this.tg?.client;
        if (!client || typeof client !== 'object') return false;
        const health = getRpcHealth(client);
        return health.lastRpcOkAt !== null && Date.now() - health.lastRpcOkAt < 10_000;
      },
      onStateChange: (snapshot) => {
        const telegramSession = this.tg && (this.status === 'conectado' || this.status === 'montado') ? 'connected' : 'unavailable';
        this.log(`[network] internet=${snapshot.state} telegramSession=${telegramSession}`);
        this._emit();
      },
    });

    this.tg = null;
    this.server = null;
    this.user = null;
    this._mountPromise = null;
    this._autoMountPromise = null;
    this._resumePromise = null;
    this._indexLoadPromise = null;
    this._backupTimer = null;
    this._backupDeadlineTimer = null;
    this._backupPendingSince = null;
    this._backupWatchdogFired = false;
    this._backupQueuePromise = null;
    this._backupDirty = false;
    this._backupBackoffStep = 0;
    this._backingUp = false;
    this._parando = false;
    this._transferHistory = [];
    this._lastIntegrityResult = null;
    this._updateStatus = { state: 'idle', version: null, error: null };
    this._fila = Promise.resolve();
    this._qrCancel = null;
    this.qr = null;
    this._phone = '';
    this._semRede = false;
    this._acordar = null;
    this._wakeUp = null;
    this._offline = false;
    this._tBusca = null;
    this._tSync = null;
    this._tPastas = null;
    this._tActivity = null;
    this._letters = [];
    this.onLoggedIn = null;
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';

    this.index = new IndexStore(path.join(this.dataDir, brand.localIndexFileName));
    const initialCacheDir = this.config.pastaCache || this.config.cacheDir || path.join(this.dataDir, 'cache');
    this.mounter = new Mounter({ rclonePath: options.rclonePath, cacheDir: initialCacheDir, log: this.log });
    this._nativeMount = options.nativeMount ?? null;
    this._onTransfersChanged = null;
    this._updateController = options.updateController ?? null;
    this.mounter.onUnexpectedExit = () => { this.miniaturas.parar(); this.log('A unidade foi desmontada inesperadamente.'); this._emit(); };
    this.miniaturas = new Miniaturas({
      dir: this.dataDir,
      index: this.index,
      letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null),
      log: this.log,
      onChange: () => this._emit(),
    });
    this.pastas = new FolderChannelSync(this);

    this.auditService = new AuditService();
    this.telemetryCollector = new TelemetryCollector();
    this.vfsDrainer = new VfsDirtyDrainer({
      getCacheDir: () => this.mounter?.cacheDir || path.join(this.dataDir, 'cache'),
      uploadFile: async (entry) => {
        if (!this._isConnectedAndUnlocked() || !this.server?.port) {
          throw new Error('Sessão ou DriveServer indisponível para drenar vfsMeta.');
        }
        await uploadFileToDriveServer({ port: this.server.port, token: this.token || '' }, entry.dataPath, entry.remotePath);
      },
      getMaxConcurrent: () => clampTransfers(this.config.transfersSimultaneas),
      log: this.log,
      onProgress: () => this._emit(),
    });
    this.integrityChecker = new IntegrityChecker();
    this.vaultManager = createVaultManager(this);
    this.syncCoordinator = createSyncCoordinator(this);
    this.optionsManager = createOptionsManager(this);
    this.localSync = createLocalSyncManager(this);

    this.index.load((stage, event, elapsedMs) => {
      this.log(`[startup] stage=${stage} event=${event} elapsedMs=${elapsedMs.toFixed(1)}`);
    });
    this.vaultManager.initRemembered();
    this.index.setOnChange(() => { this._scheduleBackup(); this._emit(); });
  }

  _ensureWebdavToken(): void {
    if (!this.config.webdavToken || typeof this.config.webdavToken !== 'string') {
      this.config.webdavToken = crypto.randomBytes(24).toString('hex');
      this.saveConfig(this.config);
    }
    this.token = this.config.webdavToken;
  }

  startConnectivityMonitor(): void { this.connectivityMonitor.start(); }
  stopConnectivityMonitor(): void { this.connectivityMonitor.stop(); }
  _api(): { apiId: string; apiHash: string; source: string } | null { return resolveApiCredentials(this.config); }
  setNativeMount(controller: NativeMountController | null): void { this._nativeMount = controller; }
  setOnTransfersChanged(fn: (() => void) | null): void { this._onTransfersChanged = fn; }
  /** Wires the updater so the pre-release toggle can take effect without a restart. */
  setUpdateController(controller: UpdateController | null): void { this._updateController = controller; }
  _configuredMountMode(): string { return process.platform === 'win32' ? 'cfapi' : String(this.config.modoMontagem || this.config.mountMode || 'auto'); }
  _isNativeMounted(): boolean { return Boolean(this._nativeMount && this._nativeMount.running); }
  _isNativeStarting(): boolean { return Boolean(this._nativeMount && this._nativeMount.starting); }
  _resolveMountedState(): { letter: string; mode: string; mountPath: string } | null { return resolveMountedState(this); }

  vaultStatus(): string { return this.vaultManager.status(); }
  vaultConfigurar(opts: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.configure(opts); }
  vaultDesbloquear(opts: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.unlock(opts); }
  vaultBloquear(): Promise<Record<string, unknown>> { return this.vaultManager.lock(); }
  vaultTrocarSenha(opts: { currentPassword?: string; newPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.changePassword(opts); }
  vaultExportarPayload(exportPassword?: string): Promise<{ json: string; encrypted: boolean }> { return this.vaultManager.exportPayload(exportPassword); }
  vaultImportarPayload(opts: { rawText?: string | Buffer; exportPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.importPayload(opts); }

  async refreshLetters(): Promise<string[]> { this._letters = await freeLetters(this.mounter.letter ?? undefined); this._emit(); return this._letters; }
  setApiCredentials(apiId: unknown, apiHash: unknown): { apiId: string } {
    const valid = validateApiCredentials(apiId, apiHash);
    this.config.apiId = valid.apiId;
    this.config.apiHash = valid.apiHash;
    this.saveConfig(this.config);
    this.log('Credenciais da API do Telegram salvas.');
    this._emit();
    return { apiId: valid.apiId };
  }
  startQr(): Promise<{ needPassword: boolean } | { cancelled: true }> { return startQrFlow(this); }
  cancelQr(): void { cancelQrFlow(this); }
  _shouldKeepReconnecting(): boolean { return this.status === 'reconectando' || (this.status === 'montado' && !this.user); }
  _attemptReconnectStep(attempt: number): Promise<'revoked' | 'stopped' | 'connected' | 'retry'> { return attemptReconnectStep(this, attempt); }
  resume(): Promise<boolean> {
    if (this._resumePromise) return this._resumePromise;
    this._resumePromise = resumeSession(this).finally(() => { this._resumePromise = null; });
    return this._resumePromise;
  }
  pararReconexao(): void {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._wakeUp) this._wakeUp();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }
  async sendCode(phone: unknown): Promise<{ viaApp: boolean }> {
    const normalized = normalizePhone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg!.connect();
    const res = await this.tg!.sendCode(normalized);
    this.status = 'aguardando-codigo';
    this.log('Código enviado para', normalized, res.viaApp ? '(no app do Telegram)' : '(por SMS)');
    this._emit();
    return res;
  }
  async signIn(code: string): Promise<{ needPassword: boolean }> {
    const res = await this.tg!.signIn(code);
    if (res.needPassword) { this.status = 'aguardando-senha'; this._emit(); return res; }
    await this._afterLogin();
    return res;
  }
  async checkPassword(pw: string): Promise<{ ok: true }> { await this.tg!.checkPassword(pw); await this._afterLogin(); return { ok: true }; }
  _newClient(session?: string): void { createTelegramClient(this, session); }
  _afterLogin(): Promise<void> { return afterLoginFlow(this); }
  private _isConnectedAndUnlocked(): boolean { return Boolean(this.tg && (this.status === 'conectado' || this.status === 'montado') && this.vaultStatus() === 'desbloqueado'); }
  _triggerVfsDrain(): void { if (this._isConnectedAndUnlocked() && this.server?.port) void this.vfsDrainer.trigger(); }
  _loadIndex(fresh: boolean): Promise<void> {
    if (this._indexLoadPromise) return this._indexLoadPromise;
    this._indexLoadPromise = loadInitialIndex(this, fresh).finally(() => { this._indexLoadPromise = null; });
    return this._indexLoadPromise;
  }
  _applyInitialRemote(remote: FindIndexResult, hasLocal: boolean): Promise<void> { return applyInitialRemoteIndex(this, remote, hasLocal); }

  _arqBase(): string { return this.syncCoordinator.baseIndexPath(); }
  _gravarBase(json: IndexJson): void { this.syncCoordinator.writeBase(json); }
  _serial<T>(fn: () => Promise<T>): Promise<T> { const next = (this._fila || Promise.resolve()).then(fn, fn); this._fila = next.catch(() => {}); return next; }
  buscarMudancas(): Promise<boolean> { return this.syncCoordinator.fetchChanges(); }
  _syncInfo(): Record<string, unknown> { return this.syncCoordinator.syncInfo(); }
  verificarFaltantesSync(opts?: { maxPorConversa?: number }): Promise<Record<string, unknown>> { return this.syncCoordinator.listMissingSync(opts); }
  listarConversas(): Promise<SyncDialogEntry[]> { return this.syncCoordinator.listDialogs(); }
  salvarSync(opts: { conversas?: SyncDialogEntry[]; auto?: boolean }): Record<string, unknown> { return this.syncCoordinator.saveSync(opts); }
  saveSync(opts: { conversas?: SyncDialogEntry[]; auto?: boolean }): Record<string, unknown> { return this.salvarSync(opts); }
  sincronizar(): Promise<number> { return this.syncCoordinator.syncNow(); }
  sincronizarFaltantes(): Promise<number> { return this.syncCoordinator.syncMissingNow(); }
  cicloPastas(completo: boolean): Promise<void> { return this.syncCoordinator.runFolderCycle(completo); }
  reativarPasta(chave: string): Record<string, unknown> { return this.syncCoordinator.reactivateFolder(chave); }
  pausarPasta(chave: string): Record<string, unknown> { return this.syncCoordinator.pauseFolder(chave); }
  definirPausaGlobal(pausado: boolean): Record<string, unknown> {
    this.config.syncPaused = !!pausado;
    this.saveConfig(this.config);
    this._emit();
    return this._syncInfo();
  }
  criarCanalPasta(nome: unknown): Promise<Record<string, unknown>> { return this.syncCoordinator.createFolderChannel(nome); }
  apagarOrfas(partes: IndexPart[]): Promise<void> { return this.syncCoordinator.deleteOrphans(partes); }
  deleteOrphanFolders(partes: IndexPart[]): Promise<void> { return this.apagarOrfas(partes); }

  _iniciarTimers(): void { startEngineTimers(this); }
  _pararTimers(): void { stopEngineTimers(this); }
  _gerenciarTickerAtividade(): void { manageActivityTicker(this); }
  _tickActivity(): void { tickActivity(this); }
  async _triggerAutoMount(): Promise<void> {
    if (this._autoMountPromise) return this._autoMountPromise;
    if (this._mountPromise) {
      await this._mountPromise;
      return;
    }
    if (!this.onLoggedIn || this.vaultStatus() !== 'desbloqueado' || this.mounter.letter || this._isNativeMounted()) return;
    if (this.status === 'conectado' || (this.status === 'reconectando' && this.config.session && this._api())) {
      const pending = (async (): Promise<void> => {
        await this._startServer();
        await this.onLoggedIn!();
      })();
      this._autoMountPromise = pending.finally(() => {
        if (this._autoMountPromise === pending) this._autoMountPromise = null;
      });
      return this._autoMountPromise;
    }
  }
  _recordTransferComplete(item: TransferEvent | null): void { recordTransferComplete(this, item); }
  _recordTransferError(item: (TransferEvent & { status: 'error'; error: string }) | null): void { recordTransferError(this, item); }
  _startServer(): Promise<void> { return startDriveServer(this); }
  async mount(letter?: string): Promise<unknown> {
    if (this._mountPromise) return this._mountPromise;
    this._mountPromise = this._mountImpl(letter)
      .catch((err: unknown) => { this.log('Erro ao montar:', err instanceof Error ? err.message : String(err)); throw err; })
      .finally(() => { this._mountPromise = null; this._flushEmit(); });
    this._flushEmit();
    return this._mountPromise;
  }
  _resolveDriveLetter(letter?: string): Promise<void> { return resolveDriveLetter(this, letter); }
  async _ensureServerForMount(): Promise<void> {
    if (this.server) return;
    if (this.config.session && this._api() && this.vaultStatus() === 'desbloqueado') { await this._startServer(); return; }
    throw new Error('Conecte ao Telegram primeiro.');
  }
  _mountImpl(letter?: string): Promise<unknown> { return mountDriveImpl(this, letter); }
  unmount(): Promise<void> { return unmountDrive(this); }
  _resetMountedStatus(): void {
    if (this.status === 'montado') this.status = this.user ? 'conectado' : (this.config.session && this._api() ? 'reconectando' : 'desconectado');
  }

  async limparPrevias(): Promise<void> { if (this.tg?.previews) await this.tg.previews.clear(); this.log('Cache de carregamento limpo.'); this._emit(); }
  limparHistoricoTransferencias(): { ok: true; cleared: number } {
    const count = this._transferHistory.length;
    this._transferHistory = [];
    this._recordAudit('TRANSFER_HISTORY_CLEARED', `Histórico de transferências limpo (${count} registro(s))`, { count });
    this.log('Histórico de transferências limpo.');
    this._emit();
    return { ok: true, cleared: count };
  }
  async verificarIntegridade(opts: { verificarRemoto?: boolean; scopePath?: string } = {}): Promise<IntegrityResult> {
    const result = await this.integrityChecker.verify({
      verificarRemoto: Boolean(opts.verificarRemoto),
      scopePath: opts.scopePath,
      index: this.index,
      masterKey: this._masterKey,
      tg: this.tg,
      log: this.log,
      audit: (type, detail, meta) => this._recordAudit(type, detail, meta),
      onIntegrityEvent: this.onIntegrityEvent ?? undefined,
    });
    this._lastIntegrityResult = result;
    this._emit();
    return result;
  }
  verifyIntegrity(opts: { verificarRemoto?: boolean; scopePath?: string } = {}): Promise<IntegrityResult> { return this.verificarIntegridade(opts); }
  verifyMissingSync(opts?: { maxPorConversa?: number }): Promise<Record<string, unknown>> { return this.verificarFaltantesSync(opts); }
  setMiniaturas(ligado: unknown): void {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    if (ligado && this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }
  /**
   * Persists the pre-release preference and applies it to the live updater.
   * `checkAfter` triggers an immediate check so enabling the toggle shows a
   * dev build without waiting for the next scheduled pass.
   */
  async setReceberPreRelease(ligado: unknown): Promise<void> {
    const enabled = ligado === true;
    this.config.receberPreRelease = enabled;
    this.saveConfig(this.config);
    const controller = this._updateController;
    if (!controller) {
      this._emit();
      return;
    }
    controller.setAllowPrerelease(enabled);
    this._emit();
    try {
      await controller.checkForUpdates();
    } catch {
      // The updater reports its own failures through the status channel.
    }
  }
  /**
   * Persists whether automatic updates may run. Turning it off stops the live
   * updater immediately (no further check, download or install) instead of
   * waiting for a restart.
   */
  setAtualizacaoAutomatica(ligado: unknown): void {
    const enabled = ligado !== false;
    this.config.atualizacaoAutomatica = enabled;
    this.saveConfig(this.config);
    const controller = this._updateController;
    if (controller) {
      if (enabled) {
        controller.enable?.();
      } else {
        controller.disable?.();
      }
    }
    this._emit();
  }
  setBotTokens(tokens: string[]): void {
    const next = Array.isArray(tokens) ? [...tokens] : [];
    this.config.botTokens = next;
    if (this.tg) { this.tg._botTokens = next; this.tg._botPool = null; }
  }
  setBots(bots: BotConfigEntry[]): void {
    const next = Array.isArray(bots) ? bots.map((b) => ({ ...b })) : [];
    this.config.bots = next;
    this.config.botTokens = next.map((b) => b.token);
    if (this.tg) { this.tg._bots = next; this.tg._botTokens = [...this.config.botTokens]; this.tg._botPool = null; }
  }
  setCacheSize(gb: unknown): void { this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10)); this.saveConfig(this.config); this._emit(); }
  setTransfersSimultaneas(n: unknown): number { return setSimultaneousTransfers(this, n); }
  opcoes(): RuntimeOptions { return this.optionsManager.read(); }
  readOptions(): RuntimeOptions { return this.opcoes(); }
  saveOptions(o: Record<string, unknown> = {}): Promise<RuntimeOptions> { return this.optionsManager.apply(o); }
  salvarOpcoes(o: Record<string, unknown> = {}): Promise<RuntimeOptions> { return this.optionsManager.apply(o); }
  /**
   * Debounce 30s (protects against backup storms during bursts) with a hard
   * ceiling: the FIRST pending change arms a max-defer timer
   * (BACKUP_MAX_DEFER_MS, default 5min); later changed() calls re-arm only
   * the 30s quiet timer — whichever fires first runs the backup and clears
   * both. Without the ceiling, a sparse residual trickle re-armed the 30s
   * forever and post-rev conclusions stayed in memory/journal until
   * shutdown (diagnostic final7: last save rev20505 at 03:36:29, uploads
   * continued to 03:37:38+ with no new save). Continuous bursts cannot loop
   * saves either: after a ceiling fire the ceiling re-arms from the next
   * pending change, bounding saves to at most one per ceiling window.
   */
  private _backupQuietDelayMs(forRetry = false): number {
    if (forRetry) {
      const schedule = [30_000, 60_000, 120_000, 300_000];
      const step = Number.isFinite(this._backupBackoffStep) ? this._backupBackoffStep : 0;
      const idx = Math.min(schedule.length - 1, Math.max(0, step));
      return schedule[idx];
    }
    const activeBurst = Boolean(this.server?.active && this.server.active.size > 0);
    return activeBurst ? 60_000 : 30_000;
  }

  _scheduleBackup(forRetry = false): void {
    // ABSOLUTE ceiling (ceiling-arm diagnostic 05:01 boot): the deadline is
    // armed ONCE per pending window, at the FIRST changed() of that window,
    // and NEVER re-armed by later changed() calls — residual trickle only
    // re-arms the quiet timer. (The defensive clear below only runs when
    // pending was somehow reset while a stale deadline timer survived; it
    // cannot extend an already-armed window.)
    if (this._backupPendingSince === null) {
      this._backupPendingSince = Date.now();
      if (this._backupDeadlineTimer) clearTimeout(this._backupDeadlineTimer);
      this._backupDeadlineTimer = setTimeout(() => this._runScheduledBackup('ceiling'), BACKUP_MAX_DEFER_MS);
      // Minimal arming telemetry (ceiling diagnostic #112): the dispatch
      // line proves firing, but only this line proves ARMING — with both,
      // the next session distinguishes never-armed (no line), armed-never-
      // fired (loop/timer), and fired-not-resolved (backup queue) without
      // estimating from receipt/upload timestamps.
      this.log(`[backup] armed rev=${this.index.revision()} pendingSince=${this._backupPendingSince} deadlineMs=${BACKUP_MAX_DEFER_MS}`);
    } else if (!forRetry && Date.now() - this._backupPendingSince >= BACKUP_MAX_DEFER_MS && !this._backupWatchdogFired) {
      // Overdue watchdog (ceiling runtime diagnostic): past the ceiling the
      // NEXT changed() fires immediately instead of re-arming the quiet
      // timer — guarantees a named save attempt within one residual change
      // after 5min from the FIRST pending change, even if the deadline
      // timer itself was starved, cleared or lost. The in-flight guard
      // prevents re-entry from the re-arm inside _runScheduledBackup's
      // settle handler (which calls _scheduleBackup while still overdue).
      this._backupWatchdogFired = true;
      this._runScheduledBackup('ceiling');
      return;
    }
    if (this._backupTimer) clearTimeout(this._backupTimer);
    const delayMs = this._backupQuietDelayMs(forRetry);
    this._backupTimer = setTimeout(() => this._runScheduledBackup('quiet'), delayMs);
  }

  private _runScheduledBackup(cause: 'quiet' | 'ceiling'): void {
    // Name the DISPATCH itself (before the backup lock): backupNow() uses an
    // exclusive backup queue decoupled from engine._serial so it never sits
    // behind long sync jobs.
    this.log(`[backup] dispatch cause=${cause} rev=${this.index.revision()} pendingSince=${this._backupPendingSince}`);
    // Clear ONLY the handles that fired this dispatch (captured by value):
    // a residual changed() during the backup arms NEW timers in these
    // fields; clearing by field name here would kill those fresh timers —
    // the flatline mechanism (06:59:41+ conclusions armed, settle cleared).
    const firedQuietTimer = this._backupTimer;
    const firedDeadlineTimer = this._backupDeadlineTimer;
    if (firedQuietTimer) clearTimeout(firedQuietTimer);
    if (this._backupTimer === firedQuietTimer) this._backupTimer = null;
    if (firedDeadlineTimer) clearTimeout(firedDeadlineTimer);
    if (this._backupDeadlineTimer === firedDeadlineTimer) this._backupDeadlineTimer = null;
    // Pending is cleared ONLY when the backup actually persisted (rev
    // unchanged after resolve AND 'Índice salvo' — runBackupNow now names
    // every skip). runBackupNow resolves void on skip too, so resolve alone
    // is not proof: gate on lastBackupMsgId advancing.
    const pendingRev = this.index.revision();
    const pendingSince = this._backupPendingSince;
    const beforeMsgId = (this.config as { lastBackupMsgId?: unknown }).lastBackupMsgId;
    this.backupNow().then(
      () => {
        const afterMsgId = (this.config as { lastBackupMsgId?: unknown }).lastBackupMsgId;
        const persisted = afterMsgId !== beforeMsgId;
        const coalesced = Boolean((this.tg as { _lastIndexBackupCoalesced?: boolean } | null)?._lastIndexBackupCoalesced);
        this.log(`[backup] scheduled cause=${cause} persisted=${persisted} coalesced=${coalesced} rev=${pendingRev}`);
        if ((persisted || coalesced) && this.index.revision() === pendingRev) {
          this._backupPendingSince = null;
          this._backupWatchdogFired = false;
          this._backupBackoffStep = 0;
        } else if (this.index.revision() !== pendingRev) {
          // New conclusions landed WHILE this backup ran (rev advanced
          // past pendingRev). The residual changed() already armed fresh
          // timers for them — do NOT reset/re-arm here (that would kill
          // those fresh timers and re-introduce the flatline). Just name
          // it and keep them; only if pending was somehow lost do we
          // restore it and re-arm.
          this.log(`[backup] rearmed-after-dispatch cause=${cause} rev=${this.index.revision()} persistedRev=${pendingRev}`);
          if (this._backupPendingSince === null) {
            this._backupPendingSince = pendingSince;
            this._backupWatchdogFired = false;
            this._scheduleBackup();
          }
        } else if (this._backupPendingSince !== null) {
          // Skip/failure/conflict: keep pending and re-arm with exponential backoff.
          this._backupPendingSince = pendingSince;
          this._backupBackoffStep = Math.min(3, (this._backupBackoffStep || 0) + 1);
          this._scheduleBackup(true);
        }
      },
      (e) => {
        this.log('Falha no backup do índice:', (e as Error).message);
        if (this.index.revision() !== pendingRev) {
          this.log(`[backup] rearmed-after-dispatch cause=${cause} rev=${this.index.revision()} persistedRev=${pendingRev}`);
          if (this._backupPendingSince === null) {
            this._backupPendingSince = pendingSince;
            this._backupWatchdogFired = false;
            this._scheduleBackup();
          }
        } else if (this._backupPendingSince !== null) {
          this._backupPendingSince = pendingSince;
          this._backupBackoffStep = Math.min(3, (this._backupBackoffStep || 0) + 1);
          this._scheduleBackup(true);
        }
      },
    );
  }
  _syncBeforeBackup(key: Buffer): Promise<boolean> { return syncBeforeBackup(this, key); }
  backupNow(): Promise<void> { return runBackupNow(this); }
  logout(): Promise<void> { return logoutSession(this); }
  shutdown(): Promise<void> {
    this._stopMemoryTelemetry?.();
    this._stopMemoryTelemetry = undefined;
    return shutdownEngine(this);
  }
  _collectTelemetry(): TelemetrySnapshot { return collectEngineTelemetry(this); }
  _atividadeVisivel(): VisibleActivityItem[] { return projectVisibleActivity(this.server, this.miniaturas); }
  _visibleActivity(): VisibleActivityItem[] { return projectVisibleActivity(this.server, this.miniaturas); }
  setUpdateStatus(status: Partial<UpdateStatus> = {}): UpdateStatus {
    this._updateStatus = { state: status.state || 'idle', version: status.version ?? null, error: status.error ?? null };
    this._emit();
    return this._updateStatus;
  }
  state(): Record<string, unknown> { return buildEngineState(this); }

  _recordAudit(type: string, detail: unknown, meta: Record<string, unknown> = {}): void { this.auditService.record(type, detail, meta); }
  _auditMetrics(): Record<string, unknown> { return this.auditService.metrics(); }
  auditoriaEventos(opts: Record<string, unknown> = {}): { events: AuditEvent[]; metrics: Record<string, unknown> } { return listAuditEvents(this, opts); }
  auditoriaVerificar(id?: string | number): Record<string, unknown> { const res = this.auditService.verify(id); this._emit(); return res; }
}
