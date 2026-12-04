'use strict';

const brand = require('./brand');

/**
 * Manages automatic application updates via GitHub Releases (electron-updater).
 */
class AutoUpdaterService {
  constructor() {
    this._autoUpdater = null;
    this._app = null;
    this._notificationClass = null;
    this._log = () => {};
    this._onStatus = () => {};
    this._currentStatus = { state: 'idle', version: null, error: null };
    this._initialized = false;
    this._unavailable = false;
    this._repositoryVerified = null;
  }

  getAutoUpdater() {
    if (!this._autoUpdater) this._autoUpdater = require('electron-updater').autoUpdater;
    return this._autoUpdater;
  }

  emitStatus(patch) {
    this._currentStatus = {
      state: patch.state || 'idle',
      version: patch.version ?? null,
      error: patch.error ?? null,
    };
    this._onStatus(this._currentStatus);
  }

  extractRawErrorMessage(err) {
    try {
      return this._readErrorText(err);
    } catch {
      return '';
    }
  }

  _readErrorText(err) {
    if (err && typeof err === 'object' && 'message' in err) return String(err.message);
    return String(err == null ? '' : err);
  }

  sanitizeError(err) {
    const raw = this.extractRawErrorMessage(err);
    const stripped = raw
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ')
      .trim();
    const msg = stripped || 'Falha ao verificar atualizações.';
    return msg.length > 200 ? `${msg.slice(0, 197).trimEnd()}...` : msg;
  }

  isUnavailableError(err) {
    if (!err) return false;
    const status = Number(err.statusCode || err.status || (err.response && err.response.statusCode) || 0);
    if (status === 404) return true;
    const msg = String(err.message || err);
    return /\b404\b/.test(msg) && /(release|repository|reposit[oó]rio|releases\.atom|not found|github)/i.test(msg);
  }

  readPublishConfig() {
    try {
      const pkg = require('../package.json');
      return pkg.build && pkg.build.publish ? pkg.build.publish : null;
    } catch {
      return null;
    }
  }

  parsePublishEntry(entry) {
    if (!entry) return null;
    if (typeof entry === 'string') return this._parseGithubUrl(entry);
    if (entry.provider === 'github' && entry.owner && entry.repo) {
      return { owner: String(entry.owner), repo: String(entry.repo) };
    }
    return null;
  }

  _parseGithubUrl(url) {
    const match = url.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)/i);
    if (!match) return null;
    return { owner: match[1], repo: match[2].replace(/\.git$/i, '') };
  }

  resolvePublishedRepository() {
    const publishConfig = this.readPublishConfig();
    if (!publishConfig) return null;
    const entries = Array.isArray(publishConfig) ? publishConfig : [publishConfig];
    for (const entry of entries) {
      const parsed = this.parsePublishEntry(entry);
      if (parsed) return parsed;
    }
    return null;
  }

  resolveAppVersion() {
    if (this._app && typeof this._app.getVersion === 'function') return this._app.getVersion();
    return brand.appVersion;
  }

  async checkRepositoryExists(owner, repo) {
    if (typeof fetch !== 'function') return true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;
    try {
      return await this._fetchRepositoryStatus(owner, repo, controller);
    } catch (err) {
      this._log(`Pré-checagem do repositório de atualizações falhou: ${this.sanitizeError(err)}`);
      return true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _fetchRepositoryStatus(owner, repo, controller) {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const headers = {
      'User-Agent': `${brand.appName}/${this.resolveAppVersion()}`,
      Accept: 'application/vnd.github+json',
    };
    const response = await fetch(url, { headers, signal: controller ? controller.signal : undefined });
    return response.status !== 404;
  }

  markUnavailable(reason) {
    this._unavailable = true;
    this.emitStatus({ state: 'unavailable' });
    this._log(`Atualizações desativadas: ${reason}`);
  }

  handleUpdateError(err) {
    if (this.isUnavailableError(err)) {
      this.markUnavailable('repositório/release feed não encontrado (404).');
      return;
    }
    const message = this.sanitizeError(err);
    this.emitStatus({ state: 'error', error: message });
    this._log(`Falha na verificação de atualização automática: ${message}`);
  }

  scheduleDevIdleReset() {
    setTimeout(() => {
      if (this._currentStatus.state === 'checking') this.emitStatus({ state: 'idle' });
    }, 500);
  }

  async verifyRepositoryAvailability() {
    if (this._repositoryVerified !== null) return !this._unavailable;
    const repository = this.resolvePublishedRepository();
    this._repositoryVerified = repository
      ? await this.checkRepositoryExists(repository.owner, repository.repo)
      : true;
    if (this._repositoryVerified === false) {
      this.markUnavailable(`repositório ${repository.owner}/${repository.repo} não encontrado (404).`);
      return false;
    }
    return true;
  }

  async checkForUpdates() {
    if (this._unavailable) return this._currentStatus;
    this.emitStatus({ state: 'checking' });
    if (!this._app || !this._app.isPackaged) {
      this.scheduleDevIdleReset();
      return this._currentStatus;
    }
    const available = await this.verifyRepositoryAvailability();
    if (!available || this._unavailable) return this._currentStatus;
    await this._runUpdaterCheck();
    return this._currentStatus;
  }

  async _runUpdaterCheck() {
    try {
      await this.getAutoUpdater().checkForUpdatesAndNotify();
    } catch (err) {
      this.handleUpdateError(err);
    }
  }

  installUpdate() {
    if (this._unavailable) return;
    this.getAutoUpdater().quitAndInstall();
  }

  notifyUpdateDownloaded(version) {
    const NotificationClass = this._notificationClass;
    if (!NotificationClass || typeof NotificationClass.isSupported !== 'function') return;
    if (!NotificationClass.isSupported()) return;
    new NotificationClass({
      title: `${brand.appName} - Atualização Pronta`,
      body: `A versão v${version} foi baixada. Reinicie para aplicar.`,
    }).show();
  }

  attachUpdaterEvents(autoUpdater) {
    autoUpdater.on('checking-for-update', () => this._onCheckingForUpdate());
    autoUpdater.on('update-available', (info) => this._onUpdateAvailable(info));
    autoUpdater.on('update-not-available', () => this.emitStatus({ state: 'idle' }));
    autoUpdater.on('update-downloaded', (info) => this._onUpdateDownloaded(info));
    autoUpdater.on('error', (err) => this.handleUpdateError(err));
  }

  _onCheckingForUpdate() {
    if (!this._unavailable) this.emitStatus({ state: 'checking' });
  }

  _onUpdateAvailable(info) {
    const version = info && info.version ? info.version : null;
    this.emitStatus({ state: 'downloading', version });
    this._log(`Nova versão do ${brand.appName} disponível (v${version}). Baixando atualização automaticamente...`);
  }

  _onUpdateDownloaded(info) {
    const version = info && info.version ? info.version : null;
    this.emitStatus({ state: 'downloaded', version });
    this._log(`Atualização v${version} baixada e pronta para instalação. Será aplicada ao reiniciar o ${brand.appName}.`);
    this.notifyUpdateDownloaded(version);
  }

  initialize({ app, Notification, log, onStatus } = {}) {
    this._app = app || null;
    this._notificationClass = Notification || null;
    this._log = typeof log === 'function' ? log : () => {};
    this._onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    if (this._initialized) return;
    this._initialized = true;
    this._setupUpdater();
  }

  _setupUpdater() {
    try {
      const autoUpdater = this.getAutoUpdater();
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      this.attachUpdaterEvents(autoUpdater);
      this._triggerStartupCheck();
    } catch (err) {
      this.handleUpdateError(err);
      this._log(`Não foi possível inicializar o auto-updater: ${this.sanitizeError(err)}`);
    }
  }

  _triggerStartupCheck() {
    if (!this._app || !this._app.isPackaged) return;
    this.checkForUpdates().catch((err) => this.handleUpdateError(err));
  }
}

const defaultAutoUpdaterService = new AutoUpdaterService();

module.exports = {
  AutoUpdaterService,
  initAutoUpdater: (options) => defaultAutoUpdaterService.initialize(options),
  checkForUpdates: () => defaultAutoUpdaterService.checkForUpdates(),
  installUpdate: () => defaultAutoUpdaterService.installUpdate(),
  sanitizarErro: (err) => defaultAutoUpdaterService.sanitizeError(err),
  repositorioExiste: (owner, repo) => defaultAutoUpdaterService.checkRepositoryExists(owner, repo),
};
