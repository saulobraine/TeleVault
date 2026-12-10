'use strict';

import brand = require('./brand');

/**
 * Manages automatic application updates via GitHub Releases (electron-updater).
 */
export interface UpdateStatus {
  state: string;
  version: string | null;
  error: string | null;
}

export interface PublishEntry {
  provider?: string;
  owner?: string;
  repo?: string;
  url?: string;
}

export interface RepositoryInfo {
  owner: string;
  repo: string;
}

export interface UpdaterOptions {
  app?: { isPackaged?: boolean; getVersion?: () => string } | null;
  Notification?: { isSupported?: () => boolean; new (options: { title: string; body: string }): { show: () => void } } | null;
  log?: (line: string) => void;
  onStatus?: (status: UpdateStatus) => void;
  /** Consider dev/pre-release tags too (picks the highest version overall). */
  allowPrerelease?: boolean;
}

/** Narrow surface of electron-updater's autoUpdater that this service drives. */
export interface AutoUpdaterLike {
  allowPrerelease: boolean;
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdatesAndNotify: () => Promise<void>;
  quitAndInstall: () => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

class AutoUpdaterService {
  private _autoUpdater: AutoUpdaterLike | null = null;
  private _app: { isPackaged?: boolean; getVersion?: () => string } | null = null;
  private _notificationClass: { isSupported?: () => boolean; new (options: { title: string; body: string }): { show: () => void } } | null = null;
  private _log: (line: string) => void = () => {};
  private _onStatus: (status: UpdateStatus) => void = () => {};
  private _currentStatus: UpdateStatus = { state: 'idle', version: null, error: null };
  private _initialized = false;
  private _unavailable = false;
  private _repositoryVerified: boolean | null = null;
  private _allowPrerelease = false;
  private _disabled = false;
  private _checkingTimer: ReturnType<typeof setTimeout> | null = null;

  getAutoUpdater(): AutoUpdaterLike {
    if (!this._autoUpdater) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const loaded = require('electron-updater').autoUpdater as AutoUpdaterLike;
      // A flag set before load must survive until the module is actually bound.
      loaded.allowPrerelease = this._allowPrerelease;
      this._autoUpdater = loaded;
      return loaded;
    }
    return this._autoUpdater;
  }

  /** Current pre-release preference; survives a lazily loaded electron-updater. */
  getAllowPrerelease(): boolean {
    return this._allowPrerelease;
  }

  /**
   * Includes (or excludes) pre-release tags. Electron-updater ignores every
   * pre-release while `allowPrerelease` is false, so a dev build can never be
   * discovered without this. Safe to call before the updater is loaded.
   */
  setAllowPrerelease(enabled: boolean): boolean {
    this._allowPrerelease = enabled === true;
    if (this._autoUpdater) this._autoUpdater.allowPrerelease = this._allowPrerelease;
    return this._allowPrerelease;
  }

  /** True when the user turned automatic updates off. */
  isDisabled(): boolean {
    return this._disabled;
  }

  /**
   * Stops every future check, download and install. An electron-updater download
   * already in flight cannot be aborted through its public API, so the events it
   * later emits are ignored instead and nothing reaches the user; turning the
   * toggle back on picks up from the next check.
   */
  disable(): void {
    this._disabled = true;
    const updater = this._autoUpdater;
    if (!updater) return;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
  }

  /** Re-arms updates after {@link disable}, restoring the previous download policy. */
  enable(): void {
    this._disabled = false;
    const updater = this._autoUpdater;
    if (!updater) return;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
  }

  emitStatus(patch: Partial<UpdateStatus>): void {
    this._currentStatus = {
      state: patch.state ?? 'idle',
      version: patch.version ?? null,
      error: patch.error ?? null,
    };
    this._onStatus(this._currentStatus);
  }

  private _clearCheckingWatchdog(): void {
    if (this._checkingTimer) {
      clearTimeout(this._checkingTimer);
      this._checkingTimer = null;
    }
  }

  /**
   * Watchdog for the packaged path: if electron-updater resolves without
   * emitting update-available / update-not-available / error, the card would
   * sit on 'Verificando...' forever. After the budget it falls back to idle
   * (honest "nothing found") and logs once. Dev keeps its short 500ms reset.
   */
  private _armCheckingWatchdog(budgetMs: number): void {
    this._clearCheckingWatchdog();
    this._checkingTimer = setTimeout(() => {
      this._checkingTimer = null;
      if (this._currentStatus.state === 'checking') {
        this._log(`Verificacao de atualizacao sem resposta em ${budgetMs}ms; voltando para 'idle'.`);
        this.emitStatus({ state: 'idle' });
      }
    }, budgetMs);
  }

  extractRawErrorMessage(err: unknown): string {
    try {
      return this._readErrorText(err);
    } catch {
      return '';
    }
  }

  private _readErrorText(err: unknown): string {
    if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
    return String(err == null ? '' : err);
  }

  sanitizeError(err: unknown): string {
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

  isUnavailableError(err: unknown): boolean {
    if (!err) return false;
    const status = Number((err as { statusCode?: number; status?: number; response?: { statusCode?: number } }).statusCode ?? (err as { statusCode?: number }).statusCode ?? (err as { response?: { statusCode?: number } }).response?.statusCode ?? 0);
    if (status === 404) return true;
    const msg = String((err as { message?: string }).message ?? err);
    return /\b404\b/.test(msg) && /(release|repository|reposit[oó]rio|releases\.atom|not found|github)/i.test(msg);
  }

  readPublishConfig(): PublishEntry | PublishEntry[] | null {
    try {
      const pkg = require('../package.json') as { build?: { publish?: PublishEntry | PublishEntry[] } };
      return pkg.build && pkg.build.publish ? pkg.build.publish : null;
    } catch {
      return null;
    }
  }

  parsePublishEntry(entry: PublishEntry): RepositoryInfo | null {
    if (!entry) return null;
    if (typeof entry === 'string') return this._parseGithubUrl(entry);
    if (entry.provider === 'github' && entry.owner && entry.repo) {
      return { owner: String(entry.owner), repo: String(entry.repo) };
    }
    return null;
  }

  private _parseGithubUrl(url: string): RepositoryInfo | null {
    const match = url.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)/i);
    if (!match) return null;
    return { owner: match[1], repo: match[2].replace(/\.git$/i, '') };
  }

  resolvePublishedRepository(): RepositoryInfo | null {
    const publishConfig = this.readPublishConfig();
    if (!publishConfig) return null;
    const entries = Array.isArray(publishConfig) ? publishConfig : [publishConfig];
    for (const entry of entries) {
      const parsed = this.parsePublishEntry(entry);
      if (parsed) return parsed;
    }
    return null;
  }

  resolveAppVersion(): string {
    if (this._app && typeof this._app.getVersion === 'function') return this._app.getVersion();
    return brand.appVersion;
  }

  async checkRepositoryExists(owner: string, repo: string): Promise<boolean> {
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

  private async _fetchRepositoryStatus(owner: string, repo: string, controller: AbortController | null): Promise<boolean> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const headers = {
      'User-Agent': `${brand.appName}/${this.resolveAppVersion()}`,
      Accept: 'application/vnd.github+json',
    };
    const response = await fetch(url, { headers, signal: controller?.signal });
    return response.status !== 404;
  }

  markUnavailable(reason: string): void {
    this._unavailable = true;
    this.emitStatus({ state: 'unavailable' });
    this._log(`Atualizações desativadas: ${reason}`);
  }

  handleUpdateError(err: unknown): void {
    if (this.isUnavailableError(err)) {
      this.markUnavailable('repositório/release feed não encontrado (404).');
      return;
    }
    const message = this.sanitizeError(err);
    this.emitStatus({ state: 'error', error: message });
    this._log(`Falha na verificação de atualização automática: ${this.extractRawErrorMessage(err)}`);
  }

  scheduleDevIdleReset(): void {
    setTimeout(() => {
      if (this._currentStatus.state === 'checking') this.emitStatus({ state: 'idle' });
    }, 500);
  }

  async verifyRepositoryAvailability(): Promise<boolean> {
    if (this._repositoryVerified !== null) return !this._unavailable;
    const repository = this.resolvePublishedRepository();
    this._repositoryVerified = repository
      ? await this.checkRepositoryExists(repository.owner, repository.repo)
      : true;
    if (this._repositoryVerified === false && repository) {
      this.markUnavailable(`repositório ${repository.owner}/${repository.repo} não encontrado (404).`);
      return false;
    }
    return true;
  }

  async checkForUpdates(): Promise<UpdateStatus> {
    if (this._unavailable || this._disabled) return this._currentStatus;
    this.emitStatus({ state: 'checking' });
    if (!this._app || !this._app.isPackaged) {
      this.scheduleDevIdleReset();
      return this._currentStatus;
    }
    // Packaged: arm the watchdog for the repo pre-check + updater round-trip.
    // electron-updater normally emits update-not-available/error within this
    // window; if it never does, emitStatus above never leaves 'checking'.
    this._armCheckingWatchdog(30_000);
    const available = await this.verifyRepositoryAvailability();
    if (!available || this._unavailable) {
      this._clearCheckingWatchdog();
      return this._currentStatus;
    }
    await this._runUpdaterCheck();
    return this._currentStatus;
  }

  private async _runUpdaterCheck(): Promise<void> {
    // checkForUpdatesAndNotify can throw synchronously on entry (reads app-update.yml)
    // before returning a promise. Wrap in Promise.resolve to normalize both paths.
    await Promise.resolve().then(() => this.getAutoUpdater().checkForUpdatesAndNotify())
      .catch((err) => this.handleUpdateError(err));
  }

  installUpdate(): void {
    if (this._unavailable || this._disabled) return;
    this.getAutoUpdater().quitAndInstall();
  }

  notifyUpdateDownloaded(version: string | null): void {
    const NotificationClass = this._notificationClass;
    if (!NotificationClass || typeof NotificationClass.isSupported !== 'function') return;
    if (!NotificationClass.isSupported()) return;
    new NotificationClass({
      title: `${brand.appName} - Atualização Pronta`,
      body: `A versão v${version} foi baixada. Reinicie para aplicar.`,
    }).show();
  }

  attachUpdaterEvents(autoUpdater: { on: (event: string, listener: (...args: unknown[]) => void) => void }): void {
    autoUpdater.on('checking-for-update', () => this._onCheckingForUpdate());
    autoUpdater.on('update-available', (info) => this._onUpdateAvailable(info as { version?: string }));
    autoUpdater.on('update-not-available', () => this.emitStatus({ state: 'idle' }));
    autoUpdater.on('update-downloaded', (info) => this._onUpdateDownloaded(info as { version?: string }));
    autoUpdater.on('error', (err) => this.handleUpdateError(err));
  }

  private _onCheckingForUpdate(): void {
    if (!this._unavailable) this.emitStatus({ state: 'checking' });
  }

  private _onUpdateAvailable(info: { version?: string }): void {
    if (this._disabled) return;
    const version = info && info.version ? info.version : null;
    this.emitStatus({ state: 'downloading', version });
    this._log(`Nova versão do ${brand.appName} disponível (v${version}). Baixando atualização automaticamente...`);
  }

  private _onUpdateDownloaded(info: { version?: string }): void {
    if (this._disabled) return;
    const version = info && info.version ? info.version : null;
    this.emitStatus({ state: 'downloaded', version });
    this._log(`Atualização v${version} baixada e pronta para instalação. Será aplicada ao reiniciar o ${brand.appName}.`);
    this.notifyUpdateDownloaded(version);
  }

  initialize(options: UpdaterOptions = {}): void {
    this._app = options.app || null;
    this._notificationClass = options.Notification || null;
    this._log = typeof options.log === 'function' ? options.log : () => {};
    this._onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
    if (typeof options.allowPrerelease === 'boolean') this._allowPrerelease = options.allowPrerelease;
    if (this._initialized) return;
    this._initialized = true;
    this._setupUpdater();
  }

  private _setupUpdater(): void {
    try {
      const autoUpdater = this.getAutoUpdater();
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      this.setAllowPrerelease(this._allowPrerelease);
      this.attachUpdaterEvents(autoUpdater);
      this._triggerStartupCheck();
    } catch (err) {
      this.handleUpdateError(err);
      this._log(`Não foi possível inicializar o auto-updater: ${this.sanitizeError(err)}`);
    }
  }

  private _triggerStartupCheck(): void {
    if (!this._app || !this._app.isPackaged) return;
    this.checkForUpdates().catch((err) => this.handleUpdateError(err));
  }
}

const defaultAutoUpdaterService = new AutoUpdaterService();

export const initAutoUpdater = (options: UpdaterOptions): void => defaultAutoUpdaterService.initialize(options);
export const checkForUpdates = (): Promise<UpdateStatus> => defaultAutoUpdaterService.checkForUpdates();
export const setAllowPrerelease = (enabled: boolean): boolean => defaultAutoUpdaterService.setAllowPrerelease(enabled);
export const getAllowPrerelease = (): boolean => defaultAutoUpdaterService.getAllowPrerelease();
export const installUpdate = (): void => defaultAutoUpdaterService.installUpdate();
export const sanitizarErro = (err: unknown): string => defaultAutoUpdaterService.sanitizeError(err);
export const repositorioExiste = (owner: string, repo: string): Promise<boolean> => defaultAutoUpdaterService.checkRepositoryExists(owner, repo);

export { AutoUpdaterService };