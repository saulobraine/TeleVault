'use strict';
// Engine facade: public API surface that delegates to ./engine/* controller modules.

import path = require('path');
import fs = require('fs');
import crypto = require('crypto');
import QRCode = require('qrcode');
import brand = require('../brand');
import * as cryptoMod from '../crypto';
import { IndexStore } from '../index-store';
import type { IndexJson, IndexNode, IndexPart } from '../index-store';
import { TelegramStorage } from '../telegram';
import type { FindIndexResult } from '../telegram';
import { DriveServer } from '../webdav';
import type { TransferEvent } from '../webdav';
import { Mounter, winfspInstalled, freeLetters, driveExists, chooseFreeLetter } from '../mount';
import { clampTransfers, clampLogicalPartMib, resolveTuning, toSerializableTuning } from '../tuning';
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
import type { IntegrityResult } from './integrity-checker';
import { OptionsManager } from './options-manager';
import type { RuntimeOptions } from './options-manager';
import { createLogger } from './engine-wiring';
import { createVaultManager } from './engine-wiring';
import { createSyncCoordinator } from './engine-wiring';
import { createOptionsManager } from './engine-wiring';
import { normalizePhone, withTimeout, isDecryptError } from './engine-helpers';
import type { EngineConfig, EngineOptions, EngineUser, NativeMountController, QrPayload, QrCancel, UpdateStatus } from './engine-types';

/** Core application facade. */
export class Engine {
  // Configuration & persistence
  dataDir: string;
  config: EngineConfig;
  saveConfig: (cfg: EngineConfig) => void;
  canRememberKey: boolean;
  appVersion: string;
  getWindowMaximized: () => boolean;
  onIntegrityEvent: ((result: IntegrityResult) => void) | null;
  onState: (state: Record<string, unknown>) => void;
  logLines: string[];
  log: (...args: unknown[]) => void;

  // Collaborators
  tg: TelegramStorage | null;
  server: InstanceType<typeof DriveServer> | null;
  index: IndexStore;
  mounter: Mounter;
  _nativeMount: NativeMountController | null;
  miniaturas: MiniaturasType;
  pastas: FolderChannelSync;

  // Engine subsystems
  auditService: AuditService;
  telemetryCollector: TelemetryCollector;
  vfsDrainer: VfsDirtyDrainer;
  integrityChecker: IntegrityChecker;
  vaultManager: VaultManager;
  syncCoordinator: IndexSyncCoordinator;
  optionsManager: OptionsManager;

  // Runtime state
  user: EngineUser | null;
  _mountPromise: Promise<unknown> | null;
  _backupTimer: ReturnType<typeof setTimeout> | null;
  _backingUp: boolean;
  _parando: boolean;
  _transferHistory: TransferEvent[];
  _lastIntegrityResult: IntegrityResult | null;
  _updateStatus: UpdateStatus;
  _emit(): void {
    this.onState?.(this.state());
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
  _letters: string[];
  token = '';
  onLoggedIn: (() => void | Promise<void>) | null;
  status: string;

  // Vault state delegation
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
    this.appVersion = options.appVersion || brand.appVersion;
    this.getWindowMaximized = typeof options.getWindowMaximized === 'function' ? options.getWindowMaximized : () => false;
    this.onIntegrityEvent = typeof options.onIntegrityEvent === 'function' ? options.onIntegrityEvent : null;
    this.onState = options.onState || (() => {});
    this.logLines = [];
    this.log = createLogger(this, options.log);

    this.tg = null;
    this.server = null;
    this.user = null;
    this._mountPromise = null;
    this._backupTimer = null;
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
        await uploadFileToDriveServer(
          { port: this.server.port, token: this.token || '' },
          entry.dataPath,
          entry.remotePath,
        );
      },
      maxConcurrent: Math.min(4, Number(this.config.transfersSimultaneas) || 4),
      log: this.log,
      onProgress: () => this._emit(),
    });
    this.integrityChecker = new IntegrityChecker();
    this.vaultManager = createVaultManager(this);
    this.syncCoordinator = createSyncCoordinator(this);
    this.optionsManager = createOptionsManager(this);

    this.index.load();
    this.vaultManager.initRemembered();
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
  }

  _ensureWebdavToken(): void {
    if (!this.config.webdavToken || typeof this.config.webdavToken !== 'string') {
      this.config.webdavToken = crypto.randomBytes(24).toString('hex');
      this.saveConfig(this.config);
    }
    this.token = this.config.webdavToken;
  }

  _api(): { apiId: string; apiHash: string; source: string } | null {
    return resolveApiCredentials(this.config);
  }

  setNativeMount(controller: NativeMountController | null): void {
    this._nativeMount = controller;
  }

  _configuredMountMode(): string {
    if (process.platform === 'win32') return 'cfapi';
    return String(this.config.modoMontagem || this.config.mountMode || 'auto');
  }

  _isNativeMounted(): boolean {
    return Boolean(this._nativeMount && this._nativeMount.running);
  }

  _isNativeStarting(): boolean {
    return Boolean(this._nativeMount && this._nativeMount.starting);
  }

  _resolveMountedState(): { letter: string; mode: string; mountPath: string } | null {
    if (this.mounter.letter) {
      return {
        letter: this.mounter.letter,
        mode: this.mounter.mode || 'rclone',
        mountPath: this.mounter.mountPath || '',
      };
    }
    if (this._isNativeMounted()) {
      return {
        letter: '',
        mode: 'cfapi',
        mountPath: this._nativeMount!.syncRootPath,
      };
    }
    return null;
  }

  // ---- Public API: Vault ----
  vaultStatus(): string { return this.vaultManager.status(); }
  vaultConfigurar(opts: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.configure(opts); }
  vaultDesbloquear(opts: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.unlock(opts); }
  vaultBloquear(): Promise<Record<string, unknown>> { return this.vaultManager.lock(); }
  vaultTrocarSenha(opts: { currentPassword?: string; newPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.changePassword(opts); }
  vaultExportarPayload(exportPassword?: string): Promise<{ json: string; encrypted: boolean }> { return this.vaultManager.exportPayload(exportPassword); }
  vaultImportarPayload(opts: { rawText?: string | Buffer; exportPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> { return this.vaultManager.importPayload(opts); }

  // ---- Public API: Telegram Auth ----
  async refreshLetters(): Promise<string[]> {
    this._letters = await freeLetters(this.mounter.letter ?? undefined);
    this._emit();
    return this._letters;
  }

  setApiCredentials(apiId: unknown, apiHash: unknown): { apiId: string } {
    const valid = validateApiCredentials(apiId, apiHash);
    this.config.apiId = valid.apiId;
    this.config.apiHash = valid.apiHash;
    this.saveConfig(this.config);
    this.log('Credenciais da API do Telegram salvas.');
    this._emit();
    return { apiId: valid.apiId };
  }

  async startQr(): Promise<{ needPassword: boolean } | { cancelled: true }> {
    if (this._qrCancel || this.status === 'reconectando') return { cancelled: true };
    const cancel: QrCancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg!.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const res = await this.tg!.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (res.needPassword) { this.status = 'aguardando-senha'; this._emit(); return res; }
      await this._afterLogin();
      return res;
    } catch (e) {
      this.qr = null;
      if ((e as { cancelled?: boolean }).cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr(): void {
    const cancel = this._qrCancel;
    if (!cancel) return;
    cancel.cancelled = true;
    if (cancel.wake) cancel.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  _shouldKeepReconnecting(): boolean {
    return this.status === 'reconectando' || (this.status === 'montado' && !this.user);
  }

  async _attemptReconnectStep(attempt: number): Promise<'revoked' | 'stopped' | 'connected' | 'retry'> {
    try {
      this._newClient();
      await withTimeout(this.tg!.connect(), 25000);
      const valid = await withTimeout(this.tg!.isSessionValid(), 25000);
      if (valid === false) {
        this.log('O Telegram encerrou esta sessão (removida em Dispositivos?). Entre de novo.');
        this.config.session = '';
        this.saveConfig(this.config);
        this.status = 'desconectado';
        this._emit();
        return 'revoked';
      }
      if (!this._shouldKeepReconnecting()) return 'stopped';
      await this._afterLogin();
      return 'connected';
    } catch (e) {
      if (!this._shouldKeepReconnecting()) return 'stopped';
      const delaySec = Math.min(5 * (attempt + 1), 30);
      this._semRede = true;
      this.log(`Sem conexão com o Telegram (${(e as { errorMessage?: string }).errorMessage || (e as Error).message}). Tentando de novo em ${delaySec}s...`);
      this._emit();
      await new Promise<void>((resolve) => { this._wakeUp = resolve; setTimeout(resolve, delaySec * 1000); });
      return 'retry';
    } finally {
      this._offline = this._shouldKeepReconnecting() && this._offline;
    }
  }

  async resume(): Promise<boolean> {
    if (!this._api() || !this.config.session) {
      this.log(`Sem login salvo (API: ${this._api() ? 'ok' : 'falta'}, sessão: ${this.config.session ? 'ok' : 'vazia'}). Mostrando login.`);
      this.status = 'desconectado';
      this._emit();
      return false;
    }
    this.log('Entrando com o login salvo...');
    if (this.status !== 'montado') this.status = 'reconectando';
    this._emit();
    await this._triggerAutoMount().catch(() => {});
    for (let attempt = 0; this._shouldKeepReconnecting(); attempt++) {
      const outcome = await this._attemptReconnectStep(attempt);
      if (outcome === 'connected') return true;
      if (outcome !== 'retry') return false;
    }
    return false;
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

  async checkPassword(pw: string): Promise<{ ok: true }> {
    await this.tg!.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  _newClient(session?: string): void {
    if (this.tg) this.tg.disconnect();
    const creds = this._api();
    if (!creds) throw new Error('Credenciais da API do Telegram (api_id/api_hash) não configuradas.');
    this.tg = new TelegramStorage({
      apiId: creds.apiId,
      apiHash: creds.apiHash,
      session: session === undefined ? this.config.session : session,
      log: this.log,
      cacheDir: path.join(this.dataDir, 'previas'),
    });
    this.tg.tuning = resolveTuning(this.config.tuning);
    this.tg._botTokens = Array.isArray(this.config.botTokens) ? [...this.config.botTokens] : [];
  }

  async _afterLogin(): Promise<void> {
    this.qr = null;
    this.config.session = this.tg!.sessionString();
    this.user = await withTimeout(this.tg!.me(), 30000);
    this.log('Conectado como', this.user.name || this.user.phone);
    const ch = await withTimeout(this.tg!.ensureChannel(this.config.channel), 60000);
    this.log(ch.created ? 'Canal privado criado:' : 'Usando canal:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || brand.channelTitle };
    this.saveConfig(this.config);
    if (this.server) this.server.storage = this.tg;
    await this._loadIndex(ch.created);
    if (this.status !== 'montado') this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this._emit();
    this._triggerVfsDrain();
    await this._triggerAutoMount();
  }

  private _isConnectedAndUnlocked(): boolean {
    const connected = this.status === 'conectado' || this.status === 'montado';
    return Boolean(this.tg && connected && this.vaultStatus() === 'desbloqueado');
  }

  private _triggerVfsDrain(): void {
    if (!this._isConnectedAndUnlocked() || !this.server?.port) return;
    void this.vfsDrainer.trigger();
  }

  async _loadIndex(fresh: boolean): Promise<void> {
    const hasLocal = this.index.load();
    if (fresh) {
      if (!hasLocal) this.index.saveNow();
      return;
    }
    const key = this._masterKey || this._pendingRememberedKey || null;
    try {
      const remote = await this.tg!.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null, key);
      if (remote && remote.locked && remote.rawBuf) {
        this._remoteLockedIndex = { msgId: remote.msgId, rawBuf: remote.rawBuf, kdf: remote.kdf };
        this.log('Índice remoto criptografado. Desbloqueie o cofre para restaurar.');
        this._emit();
        return;
      }
      if (remote && !remote.same) this._applyInitialRemote(remote, hasLocal);
    } catch (e) {
      this.log('Não consegui ler o índice do canal:', (e as Error).message);
    }
    this.log(`Índice: ${this.index.stats().files} arquivos, ${this.index.stats().dirs} pastas.`);
  }

  _applyInitialRemote(remote: FindIndexResult, hasLocal: boolean): void {
    if (hasLocal) {
      this.syncCoordinator.applyRemote(remote);
      return;
    }
    if (!remote.data) {
      this.log('Índice remoto sem corpo; mantendo o índice local.');
      return;
    }
    this.index.fromJSON(remote.data);
    this.index.saveNow();
    this.syncCoordinator.writeBase(remote.data);
    this.config.lastBackupMsgId = remote.msgId;
    if (remote.data.meta?.vault) this.config.vault = remote.data.meta.vault;
    this.vaultManager.resolvePendingRememberedKey();
    this.saveConfig(this.config);
    this.log(`Índice restaurado do Telegram (${this.index.stats().files} arquivos).`);
  }

  _arqBase(): string { return this.syncCoordinator.baseIndexPath(); }
  _gravarBase(json: IndexJson): void { this.syncCoordinator.writeBase(json); }

  _serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = next.catch(() => {});
    return next;
  }

  buscarMudancas(): Promise<boolean> { return this.syncCoordinator.fetchChanges(); }
  _syncInfo(): Record<string, unknown> { return this.syncCoordinator.syncInfo(); }
  verificarFaltantesSync(opts?: { maxPorConversa?: number }): Promise<Record<string, unknown>> { return this.syncCoordinator.listMissingSync(opts); }
  listarConversas(): Promise<SyncDialogEntry[]> { return this.syncCoordinator.listDialogs(); }
  salvarSync(opts: { conversas?: SyncDialogEntry[]; auto?: boolean }): Record<string, unknown> { return this.syncCoordinator.saveSync(opts); }
  saveSync(opts: { conversas?: SyncDialogEntry[]; auto?: boolean }): Record<string, unknown> { return this.salvarSync(opts); }
  sincronizar(): Promise<number> { return this.syncCoordinator.syncNow(); }
  cicloPastas(completo: boolean): Promise<void> { return this.syncCoordinator.runFolderCycle(completo); }
  reativarPasta(chave: string): Record<string, unknown> { return this.syncCoordinator.reactivateFolder(chave); }
  criarCanalPasta(nome: unknown): Promise<Record<string, unknown>> { return this.syncCoordinator.createFolderChannel(nome); }
  apagarOrfas(partes: IndexPart[]): Promise<void> { return this.syncCoordinator.deleteOrphans(partes); }
  deleteOrphanFolders(partes: IndexPart[]): Promise<void> { return this.apagarOrfas(partes); }

  _iniciarTimers(): void {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => {
      if (!this.syncCoordinator.syncPromise) this.buscarMudancas().catch((e) => this.log('Busca de mudanças falhou:', (e as Error).message));
    }, 60 * 1000);
    const auto = (): void => {
      if (this.config.syncAuto !== false && this._syncInfo().marcadas) this.sincronizar().catch(() => {});
    };
    this._tSync = setInterval(auto, 15 * 60 * 1000);
    // No immediate sync on startup. It used to fire 20 s after launch and could
    // push gigabytes through the same process that serves the UI, freezing the
    // window while the user was still looking at the drive. The periodic timer
    // above still runs, and the user can press Sincronizar whenever they want.
    if (this.config.pastasCanais !== true) return;
    const folders = (): void => {
      if (!this.syncCoordinator.syncPromise) this.cicloPastas(false).catch((e) => this.log('Pastas:', (e as { errorMessage?: string }).errorMessage || (e as Error).message));
    };
    this._tPastas = setInterval(folders, 2 * 60 * 1000);
    // Same reasoning for the folder cycle: no burst ten seconds after opening.
  }

  _pararTimers(): void {
    this._parando = true;
    if (this._tBusca) clearInterval(this._tBusca);
    if (this._tSync) clearInterval(this._tSync);
    if (this._tPastas) clearInterval(this._tPastas);
    if (this._tActivity) clearInterval(this._tActivity);
    this._tActivity = null;
  }

  _gerenciarTickerAtividade(): void {
    const active = !!(this.server && this.server.active && this.server.active.size > 0);
    if (active && !this._tActivity && !this._parando) {
      this._tActivity = setInterval(() => this._tickActivity(), 1000);
      if (typeof this._tActivity.unref === 'function') this._tActivity.unref();
      return;
    }
    if (!active && this._tActivity) {
      clearInterval(this._tActivity);
      this._tActivity = null;
    }
  }

  _tickActivity(): void {
    if (!this.server || !this.server.active || this.server.active.size === 0 || this._parando) {
      if (this._tActivity) clearInterval(this._tActivity);
      this._tActivity = null;
      return;
    }
    const now = Date.now();
    for (const item of this.server.active.values()) {
      if (item && item._changedAt && now - (item._changedAt as number) > 3000) item.speedBps = 0;
    }
    this._emit();
  }

  async _triggerAutoMount(): Promise<void> {
    if (!this.onLoggedIn || this.vaultStatus() !== 'desbloqueado' || this.mounter.letter || this._isNativeMounted()) return;
    if (this.status === 'conectado' || (this.status === 'reconectando' && this.config.session && this._api())) {
      await this._startServer();
      await this.onLoggedIn();
    }
  }

  _recordTransferComplete(item: TransferEvent | null): void {
    if (!item) return;
    const thumb = this.miniaturas?.atual ? String(this.miniaturas.atual).split('/').pop() : null;
    if (item.direction === 'download' && item.name === thumb && (item.total || 0) < 8 * 1024 * 1024) return;
    this._transferHistory.push(item);
    if (this._transferHistory.length > 200) this._transferHistory.splice(0, this._transferHistory.length - 200);
    this._emit();
  }

  async _startServer(): Promise<void> {
    if (this.server) return;
    if (!this.token) this._ensureWebdavToken();
    const pa = this.pastas;
    const pastasOn = (): boolean => this.config.pastasCanais === true;
    this.server = new DriveServer({
      index: this.index,
      storage: this.tg?.peer ? this.tg : null,
      tmpDir: path.join(this.dataDir, 'temp'),
      token: this.token,
      log: this.log,
      onActivity: () => { this._gerenciarTickerAtividade(); this._emit(); },
      onTransferComplete: (item) => this._recordTransferComplete(item),
      getMasterKey: () => this._masterKey,
      getVaultEpoch: () => this._vaultEpoch,
      // Logical part size: each part becomes one Telegram message, so this is
      // both the recovery granularity and the split size for large files.
      getPartSizeMib: () => {
        const raw = this.config.partSizeMib ?? (this.config.tuning as Record<string, unknown> | undefined)?.logicalPartMib;
        return clampLogicalPartMib(raw);
      },
      maxUploads: clampTransfers(this.config.transfersSimultaneas ?? (this.config.tuning as Record<string, unknown> | undefined)?.transfers),
      hooks: {
        channelFor: (p: string) => (pastasOn() ? pa.channelForPath(p) : null),
        onFolderCreated: (p: string) => { if (pastasOn()) pa.onFolderCreated(p); },
        onMoved: (a: string, b: string, c: boolean) => { if (pastasOn()) pa.onMoved(a, b, c); },
        beforeDelete: (p: string) => (pastasOn() ? pa.beforeDelete(p) : false),
        onList: (files: IndexNode[]) => { if (this.tg?.peer) this.tg.prewarm(files); this.miniaturas.prioritize(files); },
      },
    });
    this.server.cleanupTempFiles();
    await this.server.start(this.config.webdavPort || 48721);
    this.log('Servidor local pronto na porta', this.server.port);
  }

  async mount(letter?: string): Promise<unknown> {
    if (this._mountPromise) return this._mountPromise;
    this._mountPromise = this._mountImpl(letter)
      .catch((err: unknown) => {
        // Log once per mount attempt, even when several callers share the promise.
        this.log('Erro ao montar:', err instanceof Error ? err.message : String(err));
        throw err;
      })
      .finally(() => {
        this._mountPromise = null;
        this._emit();
      });
    this._emit();
    return this._mountPromise;
  }

  /**
   * Picks the drive letter to mount on. Order of preference:
   *   1. the letter the user saved, if it is free
   *   2. T:, the product default, if it is free
   *   3. the last free letter the OS offers
   * A saved letter that is now busy must not block startup — the user asked for
   * the app to open regardless and simply tell them where the drive landed.
   */
  async _resolveDriveLetter(letter?: string): Promise<void> {
    if (letter) {
      this.config.letter = letter;
      this.saveConfig(this.config);
      return;
    }

    const normalize = (raw: unknown): string =>
      String(raw || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);

    const saved = normalize(this.config.letter) || 'T';
    const preferred = await this._pickFreeLetter([saved, 'T']);
    if (preferred) {
      if (this.config.letter !== preferred) {
        this.config.letter = preferred;
        this.saveConfig(this.config);
      }
      return;
    }

    // Everything is taken: keep the saved letter so the error names a real one.
    if (this.config.letter !== saved) {
      this.config.letter = saved;
      this.saveConfig(this.config);
    }
    this.log(`Nenhuma letra livre encontrada; mantendo ${saved}: e informando ao montar.`);
  }

  /** First candidate that is genuinely free, else any free letter from the OS. */
  private async _pickFreeLetter(candidates: string[]): Promise<string | null> {
    // Probe synchronously per candidate, then delegate the ordering rule to the
    // pure helper so tests can pin it without mounting anything.
    const busy: Record<string, boolean> = {};
    for (const candidate of candidates) {
      if (candidate) busy[candidate] = await driveExists(candidate);
    }
    const free = await freeLetters();
    return chooseFreeLetter(candidates, (l) => busy[l] === true, free);
  }

  async _ensureServerForMount(): Promise<void> {
    if (this.server) return;
    if (this.config.session && this._api() && this.vaultStatus() === 'desbloqueado') {
      await this._startServer();
      return;
    }
    throw new Error('Conecte ao Telegram primeiro.');
  }

  /**
   * Mounts on the configured letter, and if that letter turned out to be taken
   * between the free-letters scan and the mount itself, retries once on a fresh
   * letter instead of failing the whole startup. Only a letter conflict triggers
   * the retry: a vault/network failure would just fail twice.
   */
  private async _mountWithFallback(mountPath: string | undefined): Promise<Awaited<ReturnType<Mounter['mount']>>> {
    const mountOn = (letter: string) => this.mounter.mount({
      letter,
      mountPath,
      port: this.server!.port,
      token: this.token ?? undefined,
      label: brand.volumeLabel,
      cacheSizeGB: this.config.cacheSizeGB,
      transfers: clampTransfers(this.config.transfersSimultaneas),
      getLastActivity: () => this.server?.lastRequestAt || 0,
    });

    const first = String(this.config.letter || 'T');
    try {
      return await mountOn(first);
    } catch (err) {
      if (!/já está em uso|letra .*em uso/i.test(String((err as Error).message || ''))) throw err;
      const alt = (await freeLetters()).filter((l) => l !== first).pop();
      if (!alt) throw err;
      this.log(`Letra ${first}: ficou ocupada antes de montar; tentando ${alt}:.`);
      this.config.letter = alt;
      this.saveConfig(this.config);
      return mountOn(alt);
    }
  }

  private async _startNativeMount(): Promise<boolean> {
    if (!this._nativeMount) return false;
    if (this.config.syncRootPath && this._nativeMount.setSyncRootPath) {
      this._nativeMount.setSyncRootPath(String(this.config.syncRootPath));
    }
    return this._nativeMount.start();
  }

  private _isMountInvalidated(statusBefore: string): boolean {
    return this.vaultStatus() !== 'desbloqueado'
      || this._parando
      || !this.server
      || (statusBefore !== 'desconectado' && this.status === 'desconectado');
  }

  async _mountImpl(letter?: string): Promise<unknown> {
    await this._ensureServerForMount();
    if (this.vaultStatus() !== 'desbloqueado') {
      throw new Error(this.vaultStatus() === 'sem-cofre' ? 'Crie a senha mestra do cofre antes de montar a unidade.' : 'Desbloqueie o cofre antes de montar a unidade.');
    }
    if (this.mounter.letter || this._isNativeMounted()) return this.state();

    const statusBefore = this.status;
    if (process.platform === 'win32') {
      if (!this._nativeMount) {
        throw new Error('Controlador nativo Cloud Files (CfApi) indisponível no Windows.');
      }
      const started = await this._startNativeMount();
      if (this._isMountInvalidated(statusBefore)) {
        await this._nativeMount.stop().catch(() => {});
        throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
      }
      if (!started) {
        throw new Error('Falha ao iniciar a pasta sincronizada via Cloud Files API (CfApi) no Windows.');
      }
      this.status = 'montado';
      this.log(`Pasta sincronizada montada em ${this._nativeMount.syncRootPath} (modo nativo).`);
      this._emit();
      this._triggerVfsDrain();
      return this.state();
    }

    if (this._configuredMountMode() === 'cfapi' && this._nativeMount) {
      const started = await this._startNativeMount();
      if (this._isMountInvalidated(statusBefore)) {
        await this._nativeMount.stop().catch(() => {});
        throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
      }
      if (started) {
        this.status = 'montado';
        this.log(`Pasta sincronizada montada em ${this._nativeMount.syncRootPath} (modo nativo).`);
        this._emit();
        return this.state();
      }
    }

    await this._resolveDriveLetter(letter);

    const cfgMount = this.config.mountPath;
    const mountPath = typeof cfgMount === 'string' && cfgMount ? cfgMount : path.join(require('os').homedir(), brand.volumeLabel);

    const res = await this._mountWithFallback(mountPath);
    if (this._isMountInvalidated(statusBefore)) {
      await this.mounter.unmount().catch(() => {});
      throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
    }
    this.status = 'montado';
    if (res.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this.log(`Unidade ${res.letter}: montada em ${res.mountPath} (${res.mode === 'rclone' ? 'modo completo' : 'modo nativo'}).`);
    this._emit();
    return this.state();
  }

  async unmount(): Promise<void> {
    this.miniaturas.parar();
    if (this._mountPromise) await this._mountPromise.catch(() => {});
    await this._nativeMount?.stop().catch(() => {});
    if (process.platform !== 'win32' || this.mounter.letter) {
      await this.mounter.unmount();
    }
    this._resetMountedStatus();
    this.log('Unidade desmontada.');
    this._emit();
  }

  _resetMountedStatus(): void {
    if (this.status === 'montado') {
      this.status = this.user ? 'conectado' : (this.config.session && this._api() ? 'reconectando' : 'desconectado');
    }
  }

  async limparPrevias(): Promise<void> {
    if (this.tg?.previews) await this.tg.previews.clear();
    this.log('Cache de carregamento limpo.');
    this._emit();
  }

  limparHistoricoTransferencias(): { ok: true; cleared: number } {
    const count = this._transferHistory.length;
    this._transferHistory = [];
    this._recordAudit('TRANSFER_HISTORY_CLEARED', `Histórico de transferências limpo (${count} registro(s))`, { count });
    this.log('Histórico de transferências limpo.');
    this._emit();
    return { ok: true, cleared: count };
  }

  async verificarIntegridade(opts: { verificarRemoto?: boolean } = {}): Promise<IntegrityResult> {
    const result = await this.integrityChecker.verify({
      verificarRemoto: Boolean(opts.verificarRemoto),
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

  verifyIntegrity(opts: { verificarRemoto?: boolean } = {}): Promise<IntegrityResult> {
    return this.verificarIntegridade(opts);
  }

  verifyMissingSync(opts?: { maxPorConversa?: number }): Promise<Record<string, unknown>> {
    return this.verificarFaltantesSync(opts);
  }

  setMiniaturas(ligado: unknown): void {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    if (ligado && this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  setBotTokens(tokens: string[]): void {
    const next = Array.isArray(tokens) ? [...tokens] : [];
    this.config.botTokens = next;
    if (this.tg) {
      this.tg._botTokens = next;
      this.tg._botPool = null;
    }
  }

  setCacheSize(gb: unknown): void {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  setTransfersSimultaneas(n: unknown): number {
    const next = clampTransfers(n);
    this.config.transfersSimultaneas = next;
    const baseTuning = this.config.tuning && typeof this.config.tuning === 'object' ? this.config.tuning : {};
    const resolved = resolveTuning({ ...baseTuning, transfers: next });
    this.config.tuning = toSerializableTuning(resolved);
    if (this.tg) this.tg.tuning = resolved;
    if (this.server && typeof this.server.setMaxUploads === 'function') {
      this.server.setMaxUploads(next);
    }
    this.saveConfig(this.config);
    this._emit();
    return next;
  }

  opcoes(): RuntimeOptions { return this.optionsManager.read(); }
  readOptions(): RuntimeOptions { return this.opcoes(); }
  saveOptions(o: Record<string, unknown> = {}): Promise<RuntimeOptions> { return this.optionsManager.apply(o); }
  salvarOpcoes(o: Record<string, unknown> = {}): Promise<RuntimeOptions> { return this.optionsManager.apply(o); }

  _scheduleBackup(): void {
    if (this._backupTimer) clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Falha no backup do índice:', (e as Error).message)), 30000);
  }

  async _syncBeforeBackup(key: Buffer): Promise<boolean> {
    try {
      const remote = await this.tg!.findLatestIndex(this.config.lastBackupMsgId, key);
      if (remote && remote.locked) {
        this.log('Backup abortado: o índice remoto está bloqueado e não pôde ser conferido.');
        return false;
      }
      if (remote && !remote.same) this.syncCoordinator.applyRemote(remote);
      return true;
    } catch (e) {
      if (isDecryptError(e)) {
        this.log('Backup abortado: erro ao decifrar o índice remoto (chave incompatível):', (e as Error).message);
        return false;
      }
      this.log('Não consegui conferir o índice do canal:', (e as Error).message);
      return true;
    }
  }

  backupNow(): Promise<void> {
    return this._serial(async () => {
      if (this._backupTimer) clearTimeout(this._backupTimer);
      this._backupTimer = null;
      if (!this.tg?.peer || !this._masterKey) return;
      this._backingUp = true;
      try {
        const epoch = this._vaultEpoch;
        const key = this._masterKey;
        if (!(await this._syncBeforeBackup(key))) return;
        if (epoch !== this._vaultEpoch || this._masterKey !== key || !this._masterKey) {
          this.log('Backup abortado: estado do cofre mudou durante a operação.');
          return;
        }
        const oldMsgId = this.config.lastBackupMsgId;
        const json = this.index.toJSON();
        const newMsgId = await this.tg!.backupIndex(json, path.join(this.dataDir, 'temp'), key);
        this.config.lastBackupMsgId = newMsgId;
        this.saveConfig(this.config);
        this.syncCoordinator.writeBase(json);
        if (oldMsgId && oldMsgId !== newMsgId) await this.tg!.deleteMessages([oldMsgId]).catch(() => {});
        this.log('Índice salvo no Telegram (rev', `${this.index.rev}).`);
      } finally {
        this._backingUp = false;
      }
    });
  }

  async logout(): Promise<void> {
    await this.shutdown();
    if (this.tg) {
      await this.tg.connect().catch(() => {});
      await this.tg.logout();
      await this.tg.disconnect();
    }
    this.vaultManager.clearKeys();
    this._remoteLockedIndex = null;
    this.config.session = '';
    this.config.channel = null;
    this.config.lastBackupMsgId = null;
    delete this.config.vault;
    this.saveConfig(this.config);
    try { fs.rmSync(path.join(this.dataDir, brand.localIndexFileName), { force: true }); } catch {}
    try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
    this.index._reset();
    this.user = null;
    this.status = 'desconectado';
    this._emit();
  }

  async shutdown(): Promise<void> {
    this.vfsDrainer.stop();
    this._pararTimers();
    this.miniaturas.parar();
    if (this._mountPromise) await this._mountPromise.catch(() => {});
    await this._nativeMount?.stop().catch(() => {});
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) {
      clearTimeout(this._backupTimer);
      this._backupTimer = null;
      await this.backupNow().catch(() => {});
    }
    try { this.index.saveNow(); } catch {}
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.status === 'montado') this.status = 'conectado';
    this.vaultManager.clearKeys();
  }

  _collectTelemetry(): TelemetrySnapshot {
    const cacheDir = this.mounter?.cacheDir || path.join(this.dataDir, 'cache');
    return this.telemetryCollector.collect({
      dataDir: this.dataDir,
      cacheDir,
      cacheSizeGB: this.config.cacheSizeGB,
      index: this.index,
      status: this.status,
      tg: this.tg,
      webdavServer: this.server,
      isStopping: () => this._parando,
      onChange: () => this._emit(),
      isNativeMode: Boolean(this._nativeMount || this.config?.mountMode === 'cfapi' || this.config?.modoMontagem === 'cfapi'),
      nativePendingOps: this._nativeMount?.status?.().pendingOps ?? 0,
    });
  }

  _atividadeVisivel(): VisibleActivityItem[] {
    return projectVisibleActivity(this.server, this.miniaturas);
  }

  // Aliases: tests and older callers use the English names.
  _visibleActivity(): VisibleActivityItem[] { return projectVisibleActivity(this.server, this.miniaturas); }

  setUpdateStatus(status: Partial<UpdateStatus> = {}): UpdateStatus {
    this._updateStatus = {
      state: status.state || 'idle',
      version: status.version ?? null,
      error: status.error ?? null,
    };
    this._emit();
    return this._updateStatus;
  }

  state(): Record<string, unknown> {
    const api = this._api();
    const vs = this.vaultStatus();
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
        remembered: !!this.config.masterKey,
        canRemember: this.canRememberKey,
        remoteLocked: !!this._remoteLockedIndex,
      },
      winMaximized: !!this.getWindowMaximized(),
      appVersion: this.appVersion,
      updateStatus: this._updateStatus,
      status: this.status,
      semRede: !!this._offline,
      user: this.user,
      hasApi: !!api,
      apiId: api ? api.apiId : '',
      apiSource: api ? api.source : null,
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      mounted: this._resolveMountedState(),
      mounting: Boolean(this._mountPromise) || this._isNativeStarting(),
      mountMode: this._configuredMountMode(),
      syncRootPath: String(this.config.syncRootPath || this._nativeMount?.syncRootPath || ''),
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      transfersSimultaneas: clampTransfers(this.config.transfersSimultaneas),
      freeLetters: this._letters || [],
      winfsp: isLinux ? true : winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: this.index.stats(),
      telemetry: this._collectTelemetry(),
      audit: this._auditMetrics(),
      integrity: this._lastIntegrityResult,
      activity: this._atividadeVisivel(),
      transferHistory: this._transferHistory.slice(-50),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      partSizeMib: this.optionsManager._resolveConfigTuning(this.config).logicalPartMib,
      tuning: toSerializableTuning(this.optionsManager._resolveConfigTuning(this.config)),
      sync: this._syncInfo(),
      previas: this.tg?.previews ? this.tg.previews.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  // Audit delegation
  _recordAudit(type: string, detail: unknown, meta: Record<string, unknown> = {}): void { this.auditService.record(type, detail, meta); }
  _auditMetrics(): Record<string, unknown> { return this.auditService.metrics(); }
  auditoriaEventos(opts: Record<string, unknown> = {}): { events: AuditEvent[]; metrics: Record<string, unknown> } {
    return this.auditService.listEvents({
      limit: typeof opts.limit === 'number' ? opts.limit : undefined,
      type: typeof opts.type === 'string' ? opts.type : undefined,
      query: typeof opts.query === 'string' ? opts.query : undefined,
      level: typeof opts.level === 'string' ? opts.level : undefined,
      category: typeof opts.category === 'string' ? opts.category : undefined,
      search: typeof opts.search === 'string' ? opts.search : undefined,
    });
  }
  auditoriaVerificar(id?: string | number): Record<string, unknown> {
    const res = this.auditService.verify(id);
    this._emit();
    return res;
  }
}