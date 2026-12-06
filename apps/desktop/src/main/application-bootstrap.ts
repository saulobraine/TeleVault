'use strict';
// Application bootstrap: single-instance enforcement, config directory, Engine wiring, IPC registration.

import { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { Engine } from '../engine';
import { setupIpcHandlers } from './ipc/ipc-handlers';
import { AutoUpdaterService, initAutoUpdater } from '../updater';
import { DriveTargetOpener } from './drive-target-opener';
import { AutoStartService } from './auto-start-service';
import { CfApiRuntime, defaultSyncRootPath } from './cfapi-runtime';
import { FileLogger } from './file-logger';
import { setupCrashGuard } from './crash-guard';
import { TrayService } from './tray-service';
import * as brand from '../brand';
import { loadConfig, saveConfig, getConfigPath, recoverLegacyDataDir, isEncryptionAvailable } from './config-store';
import { buildWindowOptions } from './window-options';
import {
  attachWindowShowHandlers,
  revealWindow,
  runBoundedQuit,
  type QuitLifecycleState,
} from './window-reveal';

/**
 * A SyncRoot must be a normal folder deep enough to be a real location. Drive
 * roots and system directories are rejected: registering one left the sync root
 * invisible to StorageProviderSyncRootManager.
 */
export function isValidSyncRoot(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  const candidate = path.resolve(raw.trim());
  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  // At least two levels below the drive: "C:\TeleVault" has 2 -> rejected.
  if (segments.length < 3) return false;
  if (/^[A-Za-z]:[\\/](Windows|Program Files( \(x86\))?|ProgramData)([\\/]|$)/i.test(candidate)) return false;
  // Never the app's own data folder. On NTFS "%APPDATA%\TeleVault" IS
  // "%APPDATA%\televault", which holds dados/ and logs/ — registering it made
  // the watcher observe the app's own log and loop forever.
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  const appDataRoot = path.resolve(appData);
  if (candidate.toLowerCase() === appDataRoot.toLowerCase()) return false;
  const appFolder = path.join(appDataRoot, 'televault');
  if (candidate.toLowerCase() === appFolder.toLowerCase()) return false;
  return true;
}

/** Resolve product icon in dev layout (`baseDir/assets`) or packaged `resourcesPath/assets`. */
export function resolveAppIconPath(
  baseDir: string,
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  platform: NodeJS.Platform = process.platform,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string {
  const fileName = platform === 'linux' ? 'icon.png' : 'icon.ico';
  const candidates = [
    path.join(baseDir, 'assets', fileName),
    resourcesPath ? path.join(resourcesPath, 'assets', fileName) : null,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, 'assets', 'icon.ico');
}

/** Resolve bundled extraResources in packaged and portable Electron layouts. */
export function resolveRclonePath(
  baseDir: string,
  platform: NodeJS.Platform = process.platform,
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string {
  const binary = platform === 'win32' ? 'rclone.exe' : 'rclone';
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'vendor', binary) : null,
    path.join(baseDir, 'vendor', binary),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  // Preserve the legacy PATH fallback for developer or system installations.
  return 'rclone';
}

/**
 * Resolve the data directory. Portable builds keep data next to the executable;
 * installed builds use the `dados` subfolder that every released version has used,
 * so upgrading never orphans an existing session.
 */
export function resolveDataDir(
  userDataDir: string,
  portableDir: string | undefined = process.env.PORTABLE_EXECUTABLE_DIR,
  dataFolderName: string = brand.dataFolderName,
): string {
  if (portableDir) return path.join(portableDir, dataFolderName);
  return path.join(userDataDir, 'dados');
}

export class ApplicationBootstrap {
  private readonly _baseDir: string;
  private readonly _engineCtor: typeof Engine;
  private readonly _rclonePath: string;
  private readonly _iconPath: string;
  private _dataDir = '';
  private _engine: Engine | null = null;
  public _mainWindow: BrowserWindow | null = null;
  private _autoUpdater: AutoUpdaterService | null = null;
  private _driveOpener: DriveTargetOpener | null = null;
  private _autoStart: AutoStartService | null = null;
  private _cfapi: CfApiRuntime | null = null;
  private _logger: FileLogger | null = null;
  private _tray: TrayService | null = null;
  private readonly _quitState: QuitLifecycleState = { isQuitting: false, cleanupDone: false };

  constructor(baseDir: string, engineCtor: typeof Engine) {
    this._baseDir = baseDir;
    this._engineCtor = engineCtor;
    this._rclonePath = this._resolveRclonePath(baseDir);
    this._iconPath = this._resolveIconPath(baseDir);
    this._wireAppEvents();
  }

  /**
   * Everything that touches safeStorage or the filesystem must run after `ready`:
   * on Windows `safeStorage.isEncryptionAvailable()` reports false before then, and
   * decrypting too early silently drops every stored secret.
   */
  async start(): Promise<void> {
    await app.whenReady();
    app.setAppUserModelId(brand.appId);

    this._dataDir = resolveDataDir(app.getPath('userData'));
    fs.mkdirSync(this._dataDir, { recursive: true });

    // Diagnostics must exist before anything else can fail.
    const logDir = path.join(this._dataDir, 'logs');
    this._logger = new FileLogger({ logDir, prefix: 'main', retentionDays: 14 });
    setupCrashGuard(
      (line: string) => { this._logger?.log(line); console.error(line); },
      path.join(this._dataDir, 'crash-reports'),
    );
    app.on('before-quit', () => this._logger?.flush());

    const migration = recoverLegacyDataDir();
    if (migration.length) this._log(`Dados recuperados de TeleVault/: ${migration.join(', ')}`);

    this._log(`--- Iniciando ${brand.appName} v${brand.appVersion} dados=${this._dataDir} cifra=${isEncryptionAvailable()}`);

    this._createEngine();
    if (!this._mainWindow) this._createWindow();
    this._warnAboutLegacyUserData();
    this._createTray();
    this._engine?.resume().catch((err: unknown) => {
      this._log(`Falha ao retomar sessão: ${err instanceof Error ? err.message : String(err)}`);
    });
    this._initAutoUpdater();
  }

  /** Tray is optional sugar: a failure here must never stop the app booting. */
  private _createTray(): void {
    try {
      this._tray = new TrayService(
        () => this._showMainWindow(),
        () => {
          this._showMainWindow();
          void this._handleLoggedIn();
        },
        () => { void this._engine?.unmount().catch(() => {}); },
        () => app.quit(),
      );
      this._tray.create();
      this._syncTrayStatus();
    } catch (err) {
      this._log(`Bandeja indisponível: ${err instanceof Error ? err.message : String(err)}`);
      this._tray = null;
    }
  }

  private _syncTrayStatus(): void {
    const engine = this._engine;
    if (!this._tray || !engine) return;
    const mounted = Boolean(engine.mounter.letter) || Boolean(this._cfapi?.running);
    const configuredNative = process.platform === 'win32'
      || (engine.config?.mountMode || engine.config?.modoMontagem) === 'cfapi';
    const mode = engine.mounter.letter
      ? engine.mounter.mode
      : (this._cfapi?.running || configuredNative ? 'cfapi' : null);
    this._tray.setStatus({
      mounted,
      mode,
      syncRootPath: mode === 'cfapi' ? (this._cfapi?.syncRootPath ?? null) : null,
    });
  }

  private _log(line: string): void {
    // A packaged Windows GUI app has no attached console: writing to stdout
    // raises EPIPE and, unguarded, takes the whole process down. The file
    // logger is the only output that can be relied on.
    try {
      console.log(line);
    } catch {
      // no console: the file log below is the record
    }
    if (!this._logger) return;
    this._logger.log(line);
    // Startup/crash diagnosis is worthless buffered: a dying process never flushes.
    this._logger.flush();
  }

  private _warnAboutLegacyUserData(): void {
    const originalPath = process.env.TELEVAULT_LEGACY_USER_DATA_DIR;
    if (!originalPath) return;

    const window = this._mainWindow;
    if (!window) return;

    const message = 'O perfil antigo do TeleVault está marcado como uma pasta de provedor Cloud Files e não pode ser usado com segurança para iniciar o aplicativo.';
    const detail = `O app abriu um perfil local separado. Os dados antigos continuam preservados em:\n${originalPath}\n\nA sessão talvez precise ser iniciada novamente. Não apague a pasta antiga; ela ainda precisa ser recuperada.`;
    this._log(`[startup] Perfil Cloud Files preservado em ${originalPath}; usando perfil local ${app.getPath('userData')}.`);
    window.once('ready-to-show', () => {
      void dialog.showMessageBox(window, {
        type: 'warning',
        title: `${brand.appName} — perfil antigo inacessível`,
        message,
        detail,
        buttons: ['Continuar'],
      });
    });
  }

  private _createEngine(): void {
    const configPath = getConfigPath(this._dataDir);
    const config = loadConfig(configPath).data;
    const saveConfigFn = (cfg: Record<string, unknown>): void => {
      saveConfig({ file: configPath, data: cfg });
    };

    const engine = new this._engineCtor({
      dataDir: this._dataDir,
      rclonePath: this._rclonePath,
      config,
      saveConfig: saveConfigFn,
      log: (line: string) => this._log(line),
      canRememberKey: this._canUseSafeStorage(),
      getWindowMaximized: () => this._mainWindow?.isMaximized() ?? false,
      onState: (state: unknown) => this._sendState(state),
      onIntegrityEvent: (evt: unknown) => this._mainWindow?.webContents.send('integridade', evt),
      appVersion: brand.appVersion,
    });

    // Auto-mount after a restored login or a fresh unlock.
    engine.onLoggedIn = () => this._handleLoggedIn();
    this._engine = engine;

    // A bare folder at a drive root is a bad SyncRoot: the installer registers
    // %APPDATA%\TeleVault, and a root-level folder is not what the shell or the
    // user expects. Reject it and fall back to the registered default.
    const configuredRoot = isValidSyncRoot(config.syncRootPath)
      ? String(config.syncRootPath)
      : defaultSyncRootPath();
    if (configuredRoot !== config.syncRootPath) {
      this._log(
        config.syncRootPath
          ? `syncRootPath inválido (${String(config.syncRootPath)}); usando ${configuredRoot}`
          : `syncRootPath inicializado: ${configuredRoot}`,
      );
      config.syncRootPath = configuredRoot;
      saveConfigFn(config);
    }
    this._cfapi = new CfApiRuntime(engine, {
      syncRootPath: configuredRoot,
      log: (...args: unknown[]) => this._log(`[cfapi] ${args.map(String).join(' ')}`),
      onStateChange: () => this._sendState(engine.state()),
    });
    engine.setNativeMount?.(this._cfapi);

    this._driveOpener = new DriveTargetOpener(engine);
    this._autoStart = new AutoStartService();
    this._registerIpc();
  }

  private _resolveRclonePath(baseDir: string): string {
    return resolveRclonePath(baseDir);
  }

  private _resolveIconPath(baseDir: string): string {
    return resolveAppIconPath(baseDir);
  }

  private _canUseSafeStorage(): boolean {
    return isEncryptionAvailable();
  }

  private _wireAppEvents(): void {
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });

    app.on('before-quit', (event) => {
      void runBoundedQuit(
        event,
        this._quitState,
        async () => {
          await this._cfapi?.stop();
          if (this._engine) await this._engine.shutdown();
          this._logger?.flush();
        },
        () => app.quit(),
        2500,
      );
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) this._createWindow();
    });

    app.on('second-instance', () => {
      this._showMainWindow();
    });
  }

  private _showMainWindow(): void {
    revealWindow(
      () => this._mainWindow,
      () => {
        this._createWindow();
        return this._mainWindow;
      },
    );
  }

  private _registerIpc(): void {
    if (!this._driveOpener) throw new Error('DriveTargetOpener not initialized');
    if (!this._autoStart) throw new Error('AutoStartService not initialized');
    if (!this._engine) throw new Error('Engine not initialized');
    setupIpcHandlers(ipcMain, this._engine, this._driveOpener, this._autoStart, this, (line) => this._log(line));
  }

  private _createWindow(): void {
    // The renderer draws its own titlebar, so the native menu bar must not exist.
    Menu.setApplicationMenu(null);
    this._mainWindow = new BrowserWindow(buildWindowOptions({
      icon: this._iconPath,
      preload: path.join(__dirname, '..', '..', 'preload.js'),
    }));

    attachWindowShowHandlers(this._mainWindow, 300, () => {
      if (process.env.NODE_ENV === 'development') {
        this._mainWindow?.webContents.openDevTools({ mode: 'detach' });
      }
    });

    this._mainWindow.on('closed', () => {
      this._mainWindow = null;
    });

    this._mainWindow.webContents.setWindowOpenHandler(() => {
      // Block external navigation to comply with zero redirecionamentos
      return { action: 'deny' };
    });

    this._mainWindow.loadFile(path.join(__dirname, '..', '..', 'renderer', 'index.html'));
  }

  private _sendState(state: unknown): void {
    this._mainWindow?.webContents.send('estado', state);
    this._syncTrayStatus();
  }

  getCfApiRuntime(): CfApiRuntime | null {
    return this._cfapi;
  }

  private async _handleLoggedIn(): Promise<void> {
    const engine = this._engine;
    if (!engine) return;
    if (engine.config.autoMount === false || engine.vaultStatus() !== 'desbloqueado') return;
    // Never run twice: CfApi and the letter mount are alternatives.
    if (this._cfapi?.running || engine.mounter.letter) return;

    engine.mount().then(() => {
      if (process.platform !== 'win32' && engine.mounter.letter) return engine.refreshLetters();
    }).catch((err: unknown) => {
      console.error('Falha ao montar:', err instanceof Error ? err.message : String(err));
    });
  }

  private _initAutoUpdater(): void {
    // `electron-builder --dir` (and portable/dev runs) ship no app-update.yml;
    // electron-updater throws on a missing feed, so only arm it when it exists.
    const feed = process.resourcesPath ? path.join(process.resourcesPath, 'app-update.yml') : '';
    if (!feed || !fs.existsSync(feed)) {
      this._log('Updater desativado: app-update.yml ausente neste build.');
      return;
    }

    this._autoUpdater = new AutoUpdaterService();
    // The updater is optional: a broken feed must never take the app down.
    try {
      initAutoUpdater({
        app,
        Notification: require('electron').Notification,
        log: (line: string) => this._log(`[updater] ${line}`),
        onStatus: (status: { state: string; version: string | null; error: string | null }) => {
          this._engine?.setUpdateStatus(status);
        },
      });
    } catch (err) {
      this._log(`Updater desativado: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
