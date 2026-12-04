'use strict';
// Core application facade: coordinates Telegram connection, cryptographic vault,
// virtual index, local WebDAV server, and Windows drive mounting.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const brand = require('./brand');
const cryptoMod = require('./crypto');
const { IndexStore } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { DriveServer } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters, driveExists, clampTransfers } = require('./mount');
const { obterCredenciaisApi, validarCredenciaisApi } = require('./chave-api');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');
const { AuditService } = require('./engine/audit-service');
const { VaultManager } = require('./engine/vault-manager');
const { TelemetryCollector, projectVisibleActivity } = require('./engine/telemetry-collector');
const { IndexSyncCoordinator } = require('./engine/index-sync-coordinator');
const { IntegrityChecker } = require('./engine/integrity-checker');
const { OptionsManager } = require('./engine/options-manager');

const DECRYPT_ERROR_RE = /unable to authenticate data|unsupported state|bad decrypt|auth(?:entication)?\s*tag|decifr|decrypt|chave incompat|payload de índice truncado|cabeçalho de índice inválido/i;

function normalizePhone(raw) {
  const s = String(raw || '').trim();
  const hasPlus = s.startsWith('+') || s.startsWith('00');
  let digits = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) digits = digits.slice(2);
  if (!hasPlus) {
    digits = digits.replace(/^0+/, '');
    if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  }
  if (digits.startsWith('55')) {
    digits = `55${digits.slice(2).replace(/^0+/, '')}`;
    const rest = digits.slice(2);
    if (rest.length !== 10 && rest.length !== 11) {
      throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
    }
  }
  if (digits.length < 8) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  return `+${digits}`;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('tempo esgotado')), ms))]);
}

function isDecryptError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'ERR_OSSL_EVP_BAD_DECRYPT' || code === 'DECRYPT_FAILED' || code.startsWith('ERR_CRYPTO_')) return true;
  return DECRYPT_ERROR_RE.test(String(err.message || ''));
}

class Engine {
  constructor({ dataDir, rclonePath, config, saveConfig, log, onState, canRememberKey, getWindowMaximized, onIntegrityEvent, appVersion }) {
    this.dataDir = dataDir;
    this.config = config || {};
    this.saveConfig = saveConfig || (() => {});
    this._ensureWebdavToken();
    this.canRememberKey = !!canRememberKey;
    this.appVersion = appVersion || brand.appVersion;
    this.getWindowMaximized = typeof getWindowMaximized === 'function' ? getWindowMaximized : () => false;
    this.onIntegrityEvent = typeof onIntegrityEvent === 'function' ? onIntegrityEvent : null;
    this.onState = onState || (() => {});
    this.logLines = [];
    this.log = this._createLogger(log);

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

    this.index = new IndexStore(path.join(dataDir, brand.localIndexFileName));
    const initialCacheDir = this.config.pastaCache || this.config.cacheDir || path.join(dataDir, 'cache');
    this.mounter = new Mounter({ rclonePath, cacheDir: initialCacheDir, log: this.log });
    this.mounter.onUnexpectedExit = () => { this.miniaturas.parar(); this.log('A unidade foi desmontada inesperadamente.'); this._emit(); };
    this.miniaturas = new Miniaturas({
      dir: dataDir,
      index: this.index,
      letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null),
      log: this.log,
      onChange: () => this._emit(),
    });
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';

    this.auditService = new AuditService();
    this.telemetryCollector = new TelemetryCollector();
    this.integrityChecker = new IntegrityChecker();
    this.vaultManager = this._createVaultManager();
    this.pastas = new Pastas(this);
    this.syncCoordinator = this._createSyncCoordinator();
    this.optionsManager = this._createOptionsManager();

    this.index.load();
    this.vaultManager.initRemembered();
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
  }

  get _masterKey() { return this.vaultManager.masterKey; }
  set _masterKey(val) { this.vaultManager.masterKey = val; }
  get _vaultEpoch() { return this.vaultManager.vaultEpoch; }
  set _vaultEpoch(val) { this.vaultManager.vaultEpoch = val; }
  get _pendingRememberedKey() { return this.vaultManager.pendingRememberedKey; }
  set _pendingRememberedKey(val) { this.vaultManager.pendingRememberedKey = val; }
  get _remoteLockedIndex() { return this.vaultManager.remoteLockedIndex; }
  set _remoteLockedIndex(val) { this.vaultManager.remoteLockedIndex = val; }

  _ensureWebdavToken() {
    if (!this.config.webdavToken || typeof this.config.webdavToken !== 'string') {
      this.config.webdavToken = crypto.randomBytes(24).toString('hex');
      this.saveConfig(this.config);
    }
    this.token = this.config.webdavToken;
  }

  _createLogger(externalLog) {
    return (...args) => {
      const text = args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      const line = `[${new Date().toLocaleTimeString('pt-BR')}] ${text}`;
      this.logLines.push(line);
      if (this.logLines.length > 300) this.logLines.shift();
      if (externalLog) externalLog(line);
      this._emit();
    };
  }

  _createVaultManager() {
    return new VaultManager({
      index: this.index,
      canRememberKey: this.canRememberKey,
      getConfig: () => this.config,
      setConfig: (cfg) => { this.config = cfg; },
      saveConfig: (cfg) => this.saveConfig(cfg),
      log: this.log,
      emit: () => this._emit(),
      audit: (type, detail, meta) => this._recordAudit(type, detail, meta),
      backupNow: () => this.backupNow(),
      hasPeer: () => !!(this.tg && this.tg.peer),
      hasActiveTransfers: () => !!(this.server && this.server.active && this.server.active.size > 0),
      writeBaseIndex: (data) => this.syncCoordinator.writeBase(data),
      triggerAutoMount: () => this._triggerAutoMount(),
      getVaultState: () => this.state().vault,
      onPostUnlock: async () => {
        if (this.status === 'conectado' && this.onLoggedIn) { this.onLoggedIn(); return; }
        await this._triggerAutoMount();
      },
      onUnlockedConnected: () => {
        if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
      },
      onLockUnmount: async () => {
        if (this._mountPromise) await this._mountPromise.catch(() => {});
        if (this.mounter.letter) await this.unmount().catch(() => {});
      },
    });
  }

  _createSyncCoordinator() {
    return new IndexSyncCoordinator({
      dataDir: this.dataDir,
      index: this.index,
      pastas: this.pastas,
      getConfig: () => this.config,
      saveConfig: (cfg) => this.saveConfig(cfg),
      getTg: () => this.tg,
      getServer: () => this.server,
      getMasterKey: () => this._masterKey,
      setRemoteLockedIndex: (remote) => { this._remoteLockedIndex = remote; },
      isStopping: () => this._parando,
      serial: (fn) => this._serial(fn),
      log: this.log,
      emit: () => this._emit(),
      audit: (type, detail, meta) => this._recordAudit(type, detail, meta),
    });
  }

  _createOptionsManager() {
    return new OptionsManager({
      dataDir: this.dataDir,
      getConfig: () => this.config,
      saveConfig: (cfg) => this.saveConfig(cfg),
      getServer: () => this.server,
      getMounter: () => this.mounter,
      getStatus: () => this.status,
      getVaultStatus: () => this.vaultStatus(),
      hasApi: () => Boolean(this._api()),
      setMiniaturas: (enabled) => this.setMiniaturas(enabled),
      mount: (letter) => this.mount(letter),
      unmount: () => this.unmount(),
      startServer: () => this._startServer(),
      emit: () => this._emit(),
      log: this.log,
    });
  }

  _recordAudit(type, detail, meta = {}) { return this.auditService.record(type, detail, meta); }
  _auditMetrics() { return this.auditService.metrics(); }
  auditoriaEventos(opts = {}) { return this.auditService.listEvents(opts); }
  auditoriaVerificar(id) {
    const res = this.auditService.verify(id);
    this._emit();
    return res;
  }

  vaultStatus() { return this.vaultManager.status(); }
  vaultConfigurar(opts) { return this.vaultManager.configure(opts); }
  vaultDesbloquear(opts) { return this.vaultManager.unlock(opts); }
  vaultBloquear() { return this.vaultManager.lock(); }
  vaultTrocarSenha(opts) { return this.vaultManager.changePassword(opts); }
  vaultExportarPayload(exportPassword) { return this.vaultManager.exportPayload(exportPassword); }
  vaultImportarPayload(opts) { return this.vaultManager.importPayload(opts); }

  async refreshLetters() {
    this._letters = await freeLetters(this.mounter.letter);
    this._emit();
    return this._letters;
  }

  _emit() {
    clearTimeout(this._emitT);
    this._emitT = setTimeout(() => this.onState(this.state()), 100);
  }

  _collectTelemetry() {
    const cacheDir = this.mounter?.cacheDir || path.join(this.dataDir, 'cache');
    return this.telemetryCollector.collect({
      dataDir: this.dataDir,
      cacheDir,
      cacheSizeGB: this.config.cacheSizeGB,
      index: this.index,
      status: this.status,
      tg: this.tg,
      webdavServer: this.webdav || this.server,
      isStopping: () => this._parando,
      onChange: () => this._emit(),
    });
  }

  _atividadeVisivel() {
    return projectVisibleActivity(this.server, this.miniaturas);
  }

  setUpdateStatus(status = {}) {
    this._updateStatus = {
      state: status.state || 'idle',
      version: status.version ?? null,
      error: status.error ?? null,
    };
    this._emit();
    return this._updateStatus;
  }

  state() {
    const api = this._api();
    const vs = this.vaultStatus();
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
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!api,
      apiId: api ? api.apiId : '',
      apiSource: api ? api.source : null,
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode } : null,
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      transfersSimultaneas: clampTransfers(this.config.transfersSimultaneas),
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: this.index.stats(),
      telemetry: this._collectTelemetry(),
      audit: this._auditMetrics(),
      integrity: this._lastIntegrityResult,
      activity: this._atividadeVisivel(),
      transferHistory: this._transferHistory.slice(-50),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      previas: this.tg?.previas ? this.tg.previas.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  _newClient(session) {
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
  }

  _api() { return obterCredenciaisApi(this.config); }

  setApiCredentials(apiId, apiHash) {
    const valid = validarCredenciaisApi(apiId, apiHash);
    this.config.apiId = valid.apiId;
    this.config.apiHash = valid.apiHash;
    this.saveConfig(this.config);
    this.log('Credenciais da API do Telegram salvas.');
    this._emit();
    return { apiId: valid.apiId };
  }

  async startQr() {
    if (this._qrCancel || this.status === 'reconectando') return;
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const res = await this.tg.qrLogin(async (url, expires) => {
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
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const cancel = this._qrCancel;
    if (!cancel) return;
    cancel.cancelled = true;
    if (cancel.wake) cancel.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  _shouldKeepReconnecting() {
    return this.status === 'reconectando' || (this.status === 'montado' && !this.user);
  }

  async _attemptReconnectStep(attempt) {
    try {
      this._newClient();
      await withTimeout(this.tg.connect(), 25000);
      const valid = await withTimeout(this.tg.sessaoValida(), 25000);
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
      this.log(`Sem conexão com o Telegram (${e.errorMessage || e.message}). Tentando de novo em ${delaySec}s...`);
      this._emit();
      await new Promise((resolve) => { this._acordar = resolve; setTimeout(resolve, delaySec * 1000); });
      return 'retry';
    } finally {
      this._semRede = this._shouldKeepReconnecting() && this._semRede;
    }
  }

  async resume() {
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

  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    const normalized = normalizePhone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const res = await this.tg.sendCode(normalized);
    this.status = 'aguardando-codigo';
    this.log('Código enviado para', normalized, res.viaApp ? '(no app do Telegram)' : '(por SMS)');
    this._emit();
    return res;
  }

  async signIn(code) {
    const res = await this.tg.signIn(code);
    if (res.needPassword) { this.status = 'aguardando-senha'; this._emit(); return res; }
    await this._afterLogin();
    return res;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    this.user = await withTimeout(this.tg.me(), 30000);
    this.log('Conectado como', this.user.name || this.user.phone);
    const ch = await withTimeout(this.tg.ensureChannel(this.config.channel), 60000);
    this.log(ch.created ? 'Canal privado criado:' : 'Usando canal:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || brand.channelTitle };
    this.saveConfig(this.config);
    if (this.server) this.server.storage = this.tg;
    await this._loadIndex(ch.created);
    if (this.status !== 'montado') this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this._emit();
    await this._triggerAutoMount();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (fresh) {
      if (!hasLocal) this.index.saveNow();
      return;
    }
    const key = this._masterKey || this._pendingRememberedKey || null;
    try {
      const remote = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null, key);
      if (remote && remote.locked) {
        this._remoteLockedIndex = remote;
        this.log('Índice remoto criptografado. Desbloqueie o cofre para restaurar.');
        this._emit();
        return;
      }
      if (remote && !remote.igual) this._applyInitialRemote(remote, hasLocal);
    } catch (e) {
      this.log('Não consegui ler o índice do canal:', e.message);
    }
    this.log(`Índice: ${this.index.stats().files} arquivos, ${this.index.stats().dirs} pastas.`);
  }

  _applyInitialRemote(remote, hasLocal) {
    if (hasLocal) {
      this.syncCoordinator.applyRemote(remote);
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

  _arqBase() { return this.syncCoordinator.baseIndexPath(); }
  _gravarBase(json) { this.syncCoordinator.writeBase(json); }

  _serial(fn) {
    const next = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = next.catch(() => {});
    return next;
  }

  buscarMudancas() { return this.syncCoordinator.fetchChanges(); }
  _syncInfo() { return this.syncCoordinator.syncInfo(); }
  verificarFaltantesSync(opts) { return this.syncCoordinator.listMissingSync(opts); }
  listarConversas() { return this.syncCoordinator.listDialogs(); }
  salvarSync(opts) { return this.syncCoordinator.saveSync(opts); }
  sincronizar() { return this.syncCoordinator.syncNow(); }
  cicloPastas(completo) { return this.syncCoordinator.runFolderCycle(completo); }
  reativarPasta(chave) { return this.syncCoordinator.reactivateFolder(chave); }
  criarCanalPasta(nome) { return this.syncCoordinator.createFolderChannel(nome); }
  apagarOrfas(partes) { return this.syncCoordinator.deleteOrphans(partes); }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => {
      if (!this.syncCoordinator.syncPromise) this.buscarMudancas().catch((e) => this.log('Busca de mudanças falhou:', e.message));
    }, 60 * 1000);
    const auto = () => {
      if (this.config.syncAuto !== false && this._syncInfo().marcadas) this.sincronizar().catch(() => {});
    };
    this._tSync = setInterval(auto, 15 * 60 * 1000);
    this._tSync1 = setTimeout(auto, 20 * 1000);
    if (this.config.pastasCanais !== true) return;
    const folders = () => {
      if (!this.syncCoordinator.syncPromise) this.cicloPastas(false).catch((e) => this.log('Pastas:', e.errorMessage || e.message));
    };
    this._tPastas = setInterval(folders, 2 * 60 * 1000);
    this._tPastas1 = setTimeout(folders, 10 * 1000);
  }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca);
    clearInterval(this._tSync);
    clearTimeout(this._tSync1);
    clearInterval(this._tPastas);
    clearTimeout(this._tPastas1);
    clearInterval(this._tAtividade);
    this._tAtividade = null;
  }

  _gerenciarTickerAtividade() {
    const active = !!(this.server && this.server.active && this.server.active.size > 0);
    if (active && !this._tAtividade && !this._parando) {
      this._tAtividade = setInterval(() => this._tickActivity(), 1000);
      if (typeof this._tAtividade.unref === 'function') this._tAtividade.unref();
      return;
    }
    if (!active && this._tAtividade) {
      clearInterval(this._tAtividade);
      this._tAtividade = null;
    }
  }

  _tickActivity() {
    if (!this.server || !this.server.active || this.server.active.size === 0 || this._parando) {
      clearInterval(this._tAtividade);
      this._tAtividade = null;
      return;
    }
    const now = Date.now();
    for (const item of this.server.active.values()) {
      if (item && item._mudouEm && now - item._mudouEm > 3000) item.speedBps = 0;
    }
    this._emit();
  }

  async _triggerAutoMount() {
    if (!this.onLoggedIn || this.vaultStatus() !== 'desbloqueado' || this.mounter.letter) return;
    if (this.status === 'conectado' || (this.status === 'reconectando' && this.config.session && this._api())) {
      await this._startServer();
      this.onLoggedIn();
    }
  }

  _recordTransferComplete(item) {
    if (!item) return;
    const thumb = this.miniaturas?.atual ? this.miniaturas.atual.split('/').pop() : null;
    if (item.direction === 'download' && item.name === thumb && (item.total || 0) < 8 * 1024 * 1024) return;
    this._transferHistory.push(item);
    if (this._transferHistory.length > 200) this._transferHistory.splice(0, this._transferHistory.length - 200);
    this._emit();
  }

  async _startServer() {
    if (this.server) return;
    if (!this.token) this._ensureWebdavToken();
    const pa = this.pastas;
    const pastasOn = () => this.config.pastasCanais === true;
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
      maxUploads: clampTransfers(this.config.transfersSimultaneas),
      ganchos: {
        canalPara: (p) => (pastasOn() ? pa.canalPara(p) : null),
        aoCriarPasta: (p) => { if (pastasOn()) pa.aoCriarPasta(p); },
        aoMover: (a, b, c) => { if (pastasOn()) pa.aoMover(a, b, c); },
        antesDeApagar: (p) => (pastasOn() ? pa.antesDeApagar(p) : false),
        aoListar: (arqs) => { if (this.tg?.peer) this.tg.preaquecer(arqs); this.miniaturas.priorizar(arqs); },
      },
    });
    this.server.limparTemporarios();
    await this.server.start(this.config.webdavPort || 48721);
    this.log('Servidor local pronto na porta', this.server.port);
  }

  async mount(letter) {
    if (this._mountPromise) return this._mountPromise;
    this._mountPromise = this._mountImpl(letter).finally(() => { this._mountPromise = null; });
    return this._mountPromise;
  }

  async _resolveDriveLetter(letter) {
    if (letter) {
      this.config.letter = letter;
      this.saveConfig(this.config);
      return;
    }
    const pref = String(this.config.letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(pref)) {
      const free = await freeLetters();
      if (free.length) {
        this.config.letter = free.includes('T') ? 'T' : free[free.length - 1];
        this.saveConfig(this.config);
      }
      return;
    }
    if (this.config.letter !== pref) {
      this.config.letter = pref;
      this.saveConfig(this.config);
    }
  }

  async _ensureServerForMount() {
    if (this.server) return;
    if (this.config.session && this._api() && this.vaultStatus() === 'desbloqueado') {
      await this._startServer();
      return;
    }
    throw new Error('Conecte ao Telegram primeiro.');
  }

  async _mountImpl(letter) {
    await this._ensureServerForMount();
    if (this.vaultStatus() !== 'desbloqueado') {
      throw new Error(this.vaultStatus() === 'sem-cofre' ? 'Crie a senha mestra do cofre antes de montar a unidade.' : 'Desbloqueie o cofre antes de montar a unidade.');
    }
    if (this.mounter.letter) return this.state();
    await this._resolveDriveLetter(letter);
    const statusBefore = this.status;
    const res = await this.mounter.mount({
      letter: this.config.letter || 'T',
      port: this.server.port,
      token: this.token,
      label: brand.volumeLabel,
      cacheSizeGB: this.config.cacheSizeGB,
      transfers: clampTransfers(this.config.transfersSimultaneas),
      mode: this.config.modoMontagem || this.config.mountMode,
    });
    const invalidated = this.vaultStatus() !== 'desbloqueado' || this._parando || !this.server || (statusBefore !== 'desconectado' && this.status === 'desconectado');
    if (invalidated) {
      await this.mounter.unmount().catch(() => {});
      throw new Error('Montagem cancelada: cofre bloqueado ou sessão desconectada durante a montagem.');
    }
    this.status = 'montado';
    if (res.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this.log(`Unidade ${res.letter}: montada (${res.mode === 'rclone' ? 'modo completo' : 'modo nativo'}).`);
    this._emit();
    return this.state();
  }

  async unmount() {
    this.miniaturas.parar();
    if (this._mountPromise) await this._mountPromise.catch(() => {});
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = this.user ? 'conectado' : (this.config.session && this._api() ? 'reconectando' : 'desconectado');
    this.log('Unidade desmontada.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg?.previas) await this.tg.previas.limpar();
    this.log('Cache de carregamento limpo.');
    this._emit();
  }

  limparHistoricoTransferencias() {
    const count = this._transferHistory.length;
    this._transferHistory = [];
    this._recordAudit('TRANSFER_HISTORY_CLEARED', `Histórico de transferências limpo (${count} registro(s))`, { count });
    this.log('Histórico de transferências limpo.');
    this._emit();
    return { ok: true, cleared: count };
  }

  async verificarIntegridade({ verificarRemoto = false } = {}) {
    const result = await this.integrityChecker.verify({
      verificarRemoto,
      index: this.index,
      masterKey: this._masterKey,
      tg: this.tg,
      log: this.log,
      audit: (type, detail, meta) => this._recordAudit(type, detail, meta),
      onIntegrityEvent: this.onIntegrityEvent,
    });
    this._lastIntegrityResult = result;
    this._emit();
    return result;
  }

  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    if (ligado && this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  setCacheSize(gb) {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  setTransfersSimultaneas(n) {
    this.config.transfersSimultaneas = clampTransfers(n);
    if (this.server && typeof this.server.setMaxUploads === 'function') {
      this.server.setMaxUploads(this.config.transfersSimultaneas);
    }
    this.saveConfig(this.config);
    this._emit();
    return this.config.transfersSimultaneas;
  }

  opcoes() {
    return this.optionsManager.read();
  }

  saveOptions(o = {}) {
    return this.optionsManager.apply(o);
  }

  salvarOpcoes(o = {}) {
    return this.optionsManager.apply(o);
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Falha no backup do índice:', e.message)), 30000);
  }

  async _syncBeforeBackup(key) {
    try {
      const remote = await this.tg.findLatestIndex(this.config.lastBackupMsgId, key);
      if (remote && remote.locked) {
        this.log('Backup abortado: o índice remoto está bloqueado e não pôde ser conferido.');
        return false;
      }
      if (remote && !remote.igual) this.syncCoordinator.applyRemote(remote);
      return true;
    } catch (e) {
      if (isDecryptError(e)) {
        this.log('Backup abortado: erro ao decifrar o índice remoto (chave incompatível):', e.message);
        return false;
      }
      this.log('Não consegui conferir o índice do canal:', e.message);
      return true;
    }
  }

  backupNow() {
    return this._serial(async () => {
      clearTimeout(this._backupTimer);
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
        const newMsgId = await this.tg.backupIndex(json, path.join(this.dataDir, 'temp'), key);
        this.config.lastBackupMsgId = newMsgId;
        this.saveConfig(this.config);
        this.syncCoordinator.writeBase(json);
        if (oldMsgId && oldMsgId !== newMsgId) await this.tg.deleteMessages([oldMsgId]).catch(() => {});
        this.log('Índice salvo no Telegram (rev', `${this.index.rev}).`);
      } finally {
        this._backingUp = false;
      }
    });
  }

  async logout() {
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

  async shutdown() {
    this._pararTimers();
    this.miniaturas.parar();
    if (this._mountPromise) await this._mountPromise.catch(() => {});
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
}

module.exports = { Engine, normalizePhone, normalizaTelefone: normalizePhone };
