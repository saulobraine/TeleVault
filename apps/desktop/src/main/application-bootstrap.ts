'use strict';
// Application bootstrap: single-instance enforcement, config directory, Engine wiring, IPC registration.

import { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { Engine } from '../engine';
import { setupIpcHandlers } from './ipc/ipc-handlers';
import { AutoUpdaterService, initAutoUpdater } from '../updater';
import { DriveTargetOpener } from './drive-target-opener';
import { AutoStartService } from './auto-start-service';
import { CfApiRuntime, defaultSyncRootPath } from './cfapi-runtime';
import { FileLogger } from './file-logger';
import { probeCloudFilesAncestorAsync } from './electron-user-data';
import { recoverSafeProfileFiles, shouldRunGenericLegacyDataRecovery } from './profile-recovery';
import { logStartupEvent, measureStartupSync, monotonicNowMs, observeStartupPromise, observeStartupSignal, type StartupLog } from './startup-timing';
import { observeRendererReadyNotice } from './renderer-ready-notice';
import { setupCrashGuard } from './crash-guard';
import { TrayService } from './tray-service';
import { loopWatchEnabled, startLoopWatch } from './loop-watch';
import * as brand from '../brand';
import { flushConfigSavesSync, loadConfig, saveConfig, getConfigPath, recoverLegacyDataDir, isEncryptionAvailable } from './config-store';
import { buildWindowOptions } from './window-options';
import {
  attachWindowShowHandlers,
  revealWindow,
  runBoundedQuit,
  shouldStartHidden,
  type QuitLifecycleState,
} from './window-reveal';
import {
  isValidSyncRoot,
  resolveRclonePath,
  resolveDataDir,
  resolveAppIconPath,
} from './bootstrap-paths';
import { killAllRegisteredChildrenSync } from './child-process-registry';

const CFAPI_STOP_TIMEOUT_MS = 1500;
const QUIT_BOUNDED_TIMEOUT_MS = 2500;

async function stopCfApiWithBound(cfapi: CfApiRuntime | null, timeoutMs: number): Promise<void> {
  if (!cfapi) return;
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      cfapi.stop().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!timedOut) return;
  cfapi.forceStop();
  killAllRegisteredChildrenSync();
}

export { isValidSyncRoot, resolveRclonePath, resolveDataDir, resolveAppIconPath };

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
  private _stopLoopWatch: (() => void) | null = null;
  private _legacyUserDataPath: string | null = null;
  private _legacyRecoveryMessage = 'Configurações e índice locais ainda não foram importados; o perfil antigo permanece intacto para recuperação manual.';
  private readonly _quitState: QuitLifecycleState = { isQuitting: false, cleanupDone: false };
  private readonly _earlyStartupLogs: string[];
  private readonly _clearStartupFallback: () => void;
  private readonly _writeStartupFallback: StartupLog;
  private readonly _registerFocusHandler?: (handler: () => void) => void;
  private _windowBootstrapDone = false;
  private _pendingSecondInstanceFocus = false;

  constructor(
    baseDir: string,
    engineCtor: typeof Engine,
    earlyStartupLogs: string[] = [],
    clearStartupFallback: () => void = () => {},
    writeStartupFallback: StartupLog = () => {},
    registerFocusHandler?: (handler: () => void) => void,
  ) {
    this._baseDir = baseDir;
    this._engineCtor = engineCtor;
    this._earlyStartupLogs = earlyStartupLogs;
    this._clearStartupFallback = clearStartupFallback;
    this._writeStartupFallback = writeStartupFallback;
    this._registerFocusHandler = registerFocusHandler;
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
    const earlyLog = (line: string): void => {
      this._earlyStartupLogs.push(line);
      this._writeStartupFallback(line);
    };
    const bootstrapStartedAt = monotonicNowMs();
    logStartupEvent(earlyLog, 'app-bootstrap', 'start', bootstrapStartedAt);

    try {
      // Opt-in: records real event-loop stalls with a stack sample, so a blocked
      // main thread is attributed instead of guessed. TELEVAULT_LOOP_WATCH=1.
      if (loopWatchEnabled()) {
        this._stopLoopWatch = startLoopWatch({
          intervalMs: 10,
          thresholdMs: 50,
          log: (line) => this._log(line),
        });
        this._log('[loop-watch] ativo (TELEVAULT_LOOP_WATCH=1)');
      }
      const readyPromise = observeStartupPromise('app-when-ready', earlyLog, app.whenReady());
      await readyPromise;
      app.setAppUserModelId(brand.appId);

      this._dataDir = resolveDataDir(app.getPath('userData'));
      fs.mkdirSync(this._dataDir, { recursive: true });

      // Diagnostics must exist before anything else can fail.
      const logDir = path.join(this._dataDir, 'logs');
      // Retention comes from the logger's default (15 daily files); no
      // per-caller override, so the window has one source of truth.
      this._logger = new FileLogger({ logDir, prefix: 'main' });
      for (const line of this._earlyStartupLogs.splice(0)) this._log(line);
      try { this._clearStartupFallback(); } catch { /* fallback cleanup is best-effort */ }
      this._sweepStaleStartupDiagnostics();
      setupCrashGuard(
        (line: string) => { this._logger?.log(line); this._logger?.flush(); },
        path.join(this._dataDir, 'crash-reports'),
      );
      app.on('before-quit', () => this._logger?.flush());
      app.on('will-quit', () => this._logger?.flush());
    } catch (error) {
      earlyLog(`[startup] Falha crítica na inicialização inicial: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      app.quit();
      return;
    }

    const legacyCloudFilesSource = process.env.TELEVAULT_LEGACY_USER_DATA_DIR;
    const redirectedFromLegacyProfile = !shouldRunGenericLegacyDataRecovery(legacyCloudFilesSource);
    const migration = redirectedFromLegacyProfile ? [] : recoverLegacyDataDir();
    if (redirectedFromLegacyProfile) {
      this._log('[startup] Migração genérica desativada para perfil de origem Cloud Files; apenas allowlist verificada será considerada.');
    }
    if (migration.length) this._log(`Dados recuperados de TeleVault/: ${migration.join(', ')}`);
    // Set the preserved-source warning before recovery so every outcome has visible UI.
    this._warnAboutLegacyUserData();
    try {
      await observeStartupPromise('legacy-profile-safe-recovery', (line) => this._log(line), this._recoverLegacyProfileMetadata(), 10_000);
    } catch (error) {
      this._legacyRecoveryMessage = 'A recuperação automática falhou; nenhum arquivo não comprovado foi importado. O perfil antigo foi preservado para recuperação manual.';
      this._log(`[startup] Recuperação seletiva falhou; perfil antigo preservado; errorName=${error instanceof Error ? error.name : 'Error'}`);
    }

    this._log(`--- Iniciando ${brand.appName} v${brand.appVersion} cifra=${isEncryptionAvailable()}`);

    try {
      measureStartupSync('engine-create', (line) => this._log(line), () => this._createEngine());
      await this._reconcileAutoStart();
      if (!this._mainWindow) this._createWindow(shouldStartHidden());
      this._windowBootstrapDone = true;
      if (this._pendingSecondInstanceFocus) {
        this._pendingSecondInstanceFocus = false;
        this._showMainWindow();
      }
    } catch (error) {
      this._log(`Falha crítica na inicialização: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      this._logger?.flush();
      app.quit();
      return;
    }
    this._createTray();
    const resumePromise = this._engine?.resume();
    if (resumePromise) {
      void observeStartupPromise('engine-resume-reconnect', (line) => this._log(line), resumePromise, 30_000).catch((err: unknown) => {
        this._log(`Falha ao retomar sessão: ${err instanceof Error ? err.name : 'Error'}`);
      });
    }
    this._initAutoUpdater();
    logStartupEvent((line) => this._log(line), 'app-bootstrap', 'end', bootstrapStartedAt);
    this._logger?.flush();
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

  private _sweepStaleStartupDiagnostics(): void {
    try {
      const tmpDir = os.tmpdir();
      const archiveDir = path.join(this._dataDir, 'logs');
      fs.mkdirSync(archiveDir, { recursive: true });
      for (const name of fs.readdirSync(tmpDir)) {
        const match = /^televault-startup-diagnostics-(\d+)\.log$/.exec(name);
        if (!match || Number(match[1]) === process.pid) continue;
        try {
          const source = path.join(tmpDir, name);
          const diagnostics = fs.readFileSync(source);
          let candidate = path.join(archiveDir, name);
          let archived = false;
          for (let attempt = 1; attempt <= 100; attempt += 1) {
            try {
              fs.writeFileSync(candidate, diagnostics, { flag: 'wx', mode: 0o600 });
              fs.rmSync(source, { force: true });
              archived = true;
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
              candidate = path.join(archiveDir, name.replace(/\.log$/, `-${attempt + 1}.log`));
            }
          }
          if (!archived) {
            this._log(`Varredura de diagnósticos: ${name} ficou no TEMP (destino cheio até -100)`);
          }
        } catch (error) {
          this._log(`Varredura de diagnósticos: ${name} ficou no TEMP (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    } catch { /* best-effort: a diagnostics sweep must never affect startup */ }
  }

  private _log(line: string): void {
    // A packaged Windows GUI app has no attached console: writing to stdout
    // raises EPIPE and, unguarded, takes the whole process down. The file
    // logger is the only output that can be relied on.
    if (!this._logger) return;
    this._logger.log(line);
  }

  private async _recoverLegacyProfileMetadata(): Promise<void> {
    const originalUserData = process.env.TELEVAULT_LEGACY_USER_DATA_DIR;
    if (!originalUserData) return;
    const sourceDataDir = resolveDataDir(originalUserData);
    const result = await recoverSafeProfileFiles(
      sourceDataDir,
      this._dataDir,
      [
        { name: 'config.json', maxBytes: 2 * 1024 * 1024 },
        { name: brand.localIndexFileName, maxBytes: 64 * 1024 * 1024 },
        { name: brand.baseIndexFileName, maxBytes: 64 * 1024 * 1024 },
      ],
      {
        probe: (filePath) => probeCloudFilesAncestorAsync(filePath),
        onCleanupResidual: (name, code) => this._log(`[startup] Limpeza de staging de recuperação pendente para allowlist=${name} error=${code}`),
      },
    );
    if (result.copied.length) {
      this._legacyRecoveryMessage = `Importados sem sobrescrever ${result.copied.join(', ')} após confirmar que eram arquivos locais comuns.`;
      this._log(`[startup] Recuperação seletiva do perfil: copiados=${result.copied.join(',')}`);
    }
    if (result.cleanupResidual?.length) {
      this._legacyRecoveryMessage += ` A limpeza de temporários locais ficou pendente (${result.cleanupResidual.join(', ')}); a cópia final já foi publicada atomicamente.`;
      this._log(`[startup] Limpeza de staging pendente; allowlist=${result.cleanupResidual.join(',')}`);
    }
    if (result.skipped.length) {
      const counts = result.skipped.reduce<Record<string, number>>((all, item) => {
        all[item.status] = (all[item.status] || 0) + 1;
        return all;
      }, {});
      this._legacyRecoveryMessage += ` Itens não importados (${Object.entries(counts).map(([status, count]) => `${status}:${count}`).join(', ')}); origem preservada para recuperação manual.`;
      this._log(`[startup] Recuperação seletiva incompleta; origem preservada; motivos=${Object.entries(counts).map(([status, count]) => `${status}:${count}`).join(',')}`);
    }
  }

  private _warnAboutLegacyUserData(): void {
    const originalPath = process.env.TELEVAULT_LEGACY_USER_DATA_DIR;
    if (!originalPath) return;
    this._legacyUserDataPath = originalPath;
    this._log('[startup] Perfil de origem não foi comprovado como local; usando perfil local alternativo. Dados antigos preservados.');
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
    engine.startConnectivityMonitor?.();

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
      onOpenInApp: async (relPath) => {
        const window = this._mainWindow;
        if (!window || window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
        window.webContents.send('navigate-to-drive-path', relPath);
      },
    });
    engine.setNativeMount?.(this._cfapi);
    engine.setOnTransfersChanged?.(() => this._cfapi?.notifyTransfersChanged());

    this._driveOpener = new DriveTargetOpener(engine);
    this._autoStart = new AutoStartService((line) => this._log(line));
    this._registerIpc();
  }

  private async _reconcileAutoStart(): Promise<void> {
    if (!this._autoStart || !this._engine) return;
    const enabled = Boolean(this._engine.config.autoStart);
    const result = await this._autoStart.apply(enabled);
    if (!result.ok && result.error) {
      this._log(`autoStart reconcile: ${result.error}`);
    }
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
          await stopCfApiWithBound(this._cfapi, CFAPI_STOP_TIMEOUT_MS);
          if (this._engine) await this._engine.shutdown();
          flushConfigSavesSync();
          this._logger?.flush();
        },
        () => app.quit(),
        QUIT_BOUNDED_TIMEOUT_MS,
      );
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) this._createWindow();
    });

    if (this._registerFocusHandler) {
      this._registerFocusHandler(() => this._handleSecondInstanceFocus());
      return;
    }

    app.on('second-instance', () => {
      this._handleSecondInstanceFocus();
    });
  }

  private _handleSecondInstanceFocus(): void {
    if (!this._windowBootstrapDone) {
      this._pendingSecondInstanceFocus = true;
      return;
    }
    this._showMainWindow();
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

  private _createWindow(startHidden = false): void {
    const windowStartedAt = monotonicNowMs();
    const log = (line: string): void => this._log(line);
    logStartupEvent(log, 'create-window', 'start', windowStartedAt);
    // The renderer draws its own titlebar, so the native menu bar must not exist.
    Menu.setApplicationMenu(null);
    this._mainWindow = new BrowserWindow(buildWindowOptions({
      icon: this._iconPath,
      preload: path.join(__dirname, '..', '..', 'preload.js'),
    }));
    observeStartupSignal('window-ready-to-show', log, (done) => { this._mainWindow?.once('ready-to-show', done); }, 45_000);
    observeStartupSignal('window-did-finish-load', log, (done) => { this._mainWindow?.webContents.once('did-finish-load', done); }, 45_000);
    const targetContents = this._mainWindow.webContents;
    const disposeRendererReadySignal = observeRendererReadyNotice((onReady) => {
      const listener = (event: Electron.IpcMainEvent): void => onReady(event.sender);
      ipcMain.on('renderer-startup-ready', listener);
      return () => ipcMain.removeListener('renderer-startup-ready', listener);
    }, targetContents, () => this._sendLegacyProfileWarning(), log, 45_000);

    attachWindowShowHandlers(this._mainWindow, 300, () => {
      if (process.env.NODE_ENV === 'development') {
        this._mainWindow?.webContents.openDevTools({ mode: 'detach' });
      }
    }, startHidden);

    this._mainWindow.on('closed', () => {
      disposeRendererReadySignal();
      this._mainWindow = null;
    });

    this._mainWindow.webContents.setWindowOpenHandler(() => {
      // Block external navigation to comply with zero redirecionamentos
      return { action: 'deny' };
    });

    const loadPromise = this._mainWindow.loadFile(path.join(__dirname, '..', '..', 'renderer', 'index.html'));
    void observeStartupPromise('renderer-load-file', log, loadPromise, 30_000);
    logStartupEvent(log, 'create-window', 'end', windowStartedAt);
  }

  private _sendLegacyProfileWarning(): void {
    const legacyPath = this._legacyUserDataPath;
    if (!legacyPath || !this._mainWindow || this._mainWindow.isDestroyed()) return;
    this._mainWindow.webContents.send('legacy-profile-warning', {
      originalPath: legacyPath,
      dataPath: path.join(legacyPath, brand.dataFolderName),
      activeDataPath: this._dataDir,
      message: `${this._legacyRecoveryMessage} Se este cofre já existia, não crie outro nem redefina a senha. Recupere primeiro o perfil/chave. Não apague nem mova arquivos online-only.`,
    });
  }

  private _sendState(state: unknown): void {
    this._mainWindow?.webContents.send('estado', state);
    this._syncTrayStatus();
  }

  getCfApiRuntime(): CfApiRuntime | null {
    return this._cfapi;
  }

  getLegacyUserDataPath(): string | null {
    return this._legacyUserDataPath;
  }

  private async _handleLoggedIn(): Promise<void> {
    const engine = this._engine;
    if (!engine) return;
    if (engine.config.autoMount === false || engine.vaultStatus() !== 'desbloqueado') return;
    // Never run twice: CfApi and the letter mount are alternatives.
    if (this._cfapi?.running || engine.mounter.letter || engine._mountPromise || engine._isNativeStarting?.()) return;

    const mountPromise = observeStartupPromise('engine-mount', (line) => this._log(line), engine.mount(), 30_000);
    mountPromise.then(() => {
      if (process.platform !== 'win32' && engine.mounter.letter) return engine.refreshLetters();
    }).catch((err: unknown) => {
      this._log(`Falha ao montar: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    });
  }

  private _initAutoUpdater(): void {
    // Portable builds unpack into %TEMP%\<guid> on every launch: process.resourcesPath
    // points there, the NSIS installer writes to Programs\TeleVault (never over the
    // portable copy), and the temp directory is wiped on exit. The download is
    // therefore always discarded, so the updater is never armed for portable.
    // Same convention as resolveDataDir() in bootstrap-paths.ts.
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
      this._log('Updater desativado: build portable (a atualização seria descartada no diretório temporário).');
      this._engine?.setUpdateStatus?.({ state: 'disabled', version: null, error: 'Atualizações desativadas neste build (portable).' });
      return;
    }
    // Explicit opt-out: never instantiate the updater, so nothing is checked,
    // downloaded or installed. Absent means enabled.
    if (this._engine?.config.atualizacaoAutomatica === false) {
      this._log('Updater desativado pela opção do usuário.');
      this._engine?.setUpdateStatus?.({ state: 'disabled', version: null, error: 'Atualizações desativadas nas opções.' });
      return;
    }
    // `electron-builder --dir` (and dev runs) ship no app-update.yml;
    // electron-updater throws on a missing feed, so only arm it when it exists.
    const feed = process.resourcesPath ? path.join(process.resourcesPath, 'app-update.yml') : '';
    if (!feed || !fs.existsSync(feed)) {
      this._log('Updater desativado: app-update.yml ausente neste build.');
      this._engine?.setUpdateStatus?.({ state: 'disabled', version: null, error: 'Atualizações desativadas neste build (sem feed de atualização).' });
      return;
    }

    this._autoUpdater = new AutoUpdaterService();
    this._engine?.setUpdateController(this._autoUpdater);
    // The updater is optional: a broken feed must never take the app down.
    try {
      initAutoUpdater({
        app,
        Notification: require('electron').Notification,
        log: (line: string) => this._log(`[updater] ${line}`),
        allowPrerelease: this._engine?.config.receberPreRelease === true,
        onStatus: (status: { state: string; version: string | null; error: string | null }) => {
          this._engine?.setUpdateStatus(status);
        },
      });
    } catch (err) {
      this._log(`Updater desativado: ${err instanceof Error ? err.message : String(err)}`);
      this._engine?.setUpdateStatus?.({ state: 'disabled', version: null, error: 'Atualizações desativadas neste build.' });
    }
  }
}
