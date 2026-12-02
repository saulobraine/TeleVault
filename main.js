'use strict';

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  shell,
  safeStorage,
  nativeImage,
  dialog,
  Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const brand = require('./src/brand');
const { Engine } = require('./src/engine');
const { winfspInstalled } = require('./src/mount');
const { AutoUpdaterService } = require('./src/updater');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const SECRET_KEYS = Object.freeze(['apiHash', 'session', 'masterKey', 'webdavToken']);
const STARTUP_APPROVED_RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const MAX_KEY_FILE_BYTES = 1048576;
const MAX_LOG_SIZE_BYTES = 1024 * 1024;
const RENDER_CRASH_WINDOW_MS = 30000;
const MAX_RENDER_RELOADS = 3;

const TELEGRAM_ERROR_MAP = Object.freeze({
  PHONE_NUMBER_INVALID: 'Número de telefone inválido. Digite com DDD, ex.: +55 00 00000-0000',
  PHONE_CODE_INVALID: 'Código incorreto.',
  PHONE_CODE_EXPIRED: 'Código expirou. Peça outro.',
  PASSWORD_HASH_INVALID: 'Senha de verificação em duas etapas incorreta.',
  API_ID_INVALID: 'As credenciais api_id/api_hash do Telegram estão inválidas. Confira os dados de my.telegram.org.',
  FLOOD_WAIT: 'Muitas tentativas. Aguarde alguns minutos.',
  PHONE_NUMBER_BANNED: 'Esse número está banido pelo Telegram.',
});

/**
 * Translates technical/Telegram errors into user-facing messages.
 */
class ErrorTranslator {
  static translate(err) {
    const message = err && (err.errorMessage || err.message) ? (err.errorMessage || err.message) : String(err);
    for (const key of Object.keys(TELEGRAM_ERROR_MAP)) {
      if (message.includes(key)) return TELEGRAM_ERROR_MAP[key];
    }
    return message;
  }
}

/**
 * Appends diagnostic lines to a size-rotated log file on disk.
 */
class FileLogger {
  constructor(logFilePath) {
    this._logFilePath = logFilePath;
  }

  write(line) {
    this._rotateIfNeeded();
    this._appendLine(line);
  }

  _rotateIfNeeded() {
    try {
      const stats = fs.statSync(this._logFilePath);
      if (stats.size > MAX_LOG_SIZE_BYTES) fs.renameSync(this._logFilePath, `${this._logFilePath}.1`);
    } catch {}
  }

  _appendLine(line) {
    try {
      fs.appendFileSync(this._logFilePath, `${line}\r\n`);
    } catch {}
  }
}

/**
 * Registers global crash handlers for main and renderer processes.
 */
class CrashGuard {
  constructor({ fileLogger, getEngine, getWindow, isQuitting, rendererHtmlPath }) {
    this._fileLogger = fileLogger;
    this._getEngine = getEngine;
    this._getWindow = getWindow;
    this._isQuitting = isQuitting;
    this._rendererHtmlPath = rendererHtmlPath;
    this._renderCrashTimestamps = [];
  }

  register() {
    process.on('uncaughtException', (err, origin) => this.handleUncaughtException(err, origin));
    process.on('unhandledRejection', (reason) => this.handleUnhandledRejection(reason));
    app.on('render-process-gone', (_event, webContents, details) => this.handleRenderProcessGone(webContents, details));
  }

  handleUncaughtException(err, origin) {
    this.logGlobalError(`uncaughtException:${origin || 'unknown'}`, err);
  }

  handleUnhandledRejection(reason) {
    this.logGlobalError('unhandledRejection', reason);
  }

  handleRenderProcessGone(webContents, details) {
    const reason = details && details.reason ? details.reason : 'unknown';
    const exitCode = details && details.exitCode !== undefined ? details.exitCode : '?';
    this.logGlobalError('render-process-gone', `reason=${reason} exitCode=${exitCode}`);
    if (this._isQuitting() || reason === 'clean-exit') return;
    this._recoverMainWindow(webContents);
  }

  _recoverMainWindow(webContents) {
    const win = this._getWindow();
    if (!win || win.isDestroyed() || webContents !== win.webContents) return;
    const now = Date.now();
    this._renderCrashTimestamps = this._renderCrashTimestamps.filter((t) => now - t < RENDER_CRASH_WINDOW_MS);
    this._renderCrashTimestamps.push(now);
    if (this._renderCrashTimestamps.length > MAX_RENDER_RELOADS) {
      this.logGlobalError('render-process-gone', 'Limite de recarregamentos do renderer atingido.');
      return;
    }
    this._reloadWindow(win);
  }

  _reloadWindow(win) {
    try {
      win.loadFile(this._rendererHtmlPath);
    } catch (err) {
      this.logGlobalError('render-process-reload', err);
    }
  }

  logGlobalError(source, err) {
    const detail = err && err.stack ? err.stack : String(err);
    const formatted = `[${new Date().toISOString()}] [${source}] ${detail}`;
    console.error(formatted);
    this._fileLogger.write(formatted);
    this._notifyEngine(source, err);
  }

  _notifyEngine(source, err) {
    const engine = this._getEngine();
    if (!engine) return;
    try {
      engine.log(`Erro interno (${source}): ${err && err.message ? err.message : String(err)}`);
    } catch {}
  }
}

/**
 * Persists configuration and DPAPI-encrypted secrets to disk atomically.
 */
class ConfigStore {
  constructor({ configFilePath, dataDir, fileLogger }) {
    this._configFilePath = configFilePath;
    this._dataDir = dataDir;
    this._fileLogger = fileLogger;
  }

  load() {
    const raw = this._readRawConfig();
    const config = { ...raw };
    delete config.masterKey;
    const mode = app.isPackaged ? 'instalado' : 'dev';
    this._fileLogger.write(`--- Iniciando ${brand.appName} v${app.getVersion()} (${mode}) dados=${this._dataDir} cifra=${safeStorage.isEncryptionAvailable()}`);
    for (const key of SECRET_KEYS) {
      this._decryptSecretKey(raw, config, key);
    }
    return config;
  }

  _readRawConfig() {
    try {
      return JSON.parse(fs.readFileSync(this._configFilePath, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') this._fileLogger.write(`config.json ilegível: ${err.message}`);
      return {};
    }
  }

  _decryptSecretKey(raw, config, key) {
    const encryptedField = `${key}Enc`;
    if (!raw[encryptedField]) {
      this._fileLogger.write(`${key}: ${config[key] ? 'em texto' : 'não salvo'}`);
      return;
    }
    this._tryDecryptField(raw[encryptedField], config, key);
    delete config[encryptedField];
  }

  _tryDecryptField(base64Value, config, key) {
    try {
      config[key] = safeStorage.decryptString(Buffer.from(base64Value, 'base64'));
      this._fileLogger.write(`${key}: lido (${config[key].length})`);
    } catch (err) {
      config[key] = '';
      this._fileLogger.write(`${key}: NÃO consegui decifrar: ${err.message}`);
    }
  }

  save(config) {
    const output = { ...config };
    const canEncrypt = safeStorage.isEncryptionAvailable();
    for (const key of SECRET_KEYS) {
      this._encryptSecretKey(output, key, canEncrypt);
    }
    const tempPath = `${this._configFilePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(output, null, 2));
    fs.renameSync(tempPath, this._configFilePath);
  }

  _encryptSecretKey(output, key, canEncrypt) {
    if (!output[key]) return;
    if (canEncrypt) {
      output[`${key}Enc`] = safeStorage.encryptString(output[key]).toString('base64');
      delete output[key];
      return;
    }
    if (key === 'masterKey') {
      this._fileLogger.write('Aviso: safeStorage indisponível; masterKey não foi salva em disco.');
      delete output[key];
    }
  }
}

/**
 * Manages Windows login auto-start registration and StartupApproved state.
 */
class AutoStartService {
  constructor({ fileLogger, getConfig, saveConfig }) {
    this._fileLogger = fileLogger;
    this._getConfig = getConfig;
    this._saveConfig = saveConfig;
  }

  getLoginItemOptions() {
    return {
      path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
      args: ['--oculto'],
    };
  }

  getState() {
    const opts = this.getLoginItemOptions();
    const config = this._getConfig();
    if (!app.isPackaged) {
      return { ativo: config.autoStart === true, bloqueado: false, existe: false, settings: null, opts };
    }
    return this._readPackagedLoginState(opts, config);
  }

  _readPackagedLoginState(opts, config) {
    try {
      const settings = app.getLoginItemSettings(opts);
      const exe = opts.path.toLowerCase();
      const items = (settings.launchItems || []).filter((item) => String(item.path || '').toLowerCase() === exe);
      const blocked = items.length > 0 && !settings.executableWillLaunchAtLogin;
      return {
        ativo: !!settings.openAtLogin || items.length > 0,
        bloqueado: blocked,
        existe: items.length > 0 || !!settings.openAtLogin,
        settings,
        opts,
      };
    } catch (err) {
      this._fileLogger.write(`autoStart: falha ao consultar item de inicialização: ${err.message}`);
      return { ativo: config.autoStart === true, bloqueado: false, existe: false, settings: null, opts };
    }
  }

  clearStartupApproved() {
    if (process.platform !== 'win32' || !app.isPackaged) return;
    try {
      execFileSync('reg', ['delete', STARTUP_APPROVED_RUN, '/v', brand.appId, '/f'], { stdio: 'ignore', windowsHide: true });
      this._fileLogger.write(`autoStart: entrada StartupApproved reativada (${brand.appId}).`);
    } catch (err) {
      if (err.status !== 1) this._fileLogger.write(`autoStart: não consegui reativar o StartupApproved: ${err.message}`);
    }
  }

  apply(enabled) {
    const opts = this.getLoginItemOptions();
    if (!app.isPackaged) {
      this._fileLogger.write(`autoStart: alteração ignorada em desenvolvimento (${enabled ? 'ligar' : 'desligar'}); sem tocar no registro.`);
      return false;
    }
    this._writeLoginItem(enabled, opts);
    if (enabled) this.clearStartupApproved();
    this._persistAutoStartFlag(enabled);
    return true;
  }

  _writeLoginItem(enabled, opts) {
    try {
      app.setLoginItemSettings({ openAtLogin: !!enabled, ...opts });
    } catch (err) {
      this._fileLogger.write(`autoStart: falha ao gravar item de inicialização: ${err.message}`);
    }
  }

  _persistAutoStartFlag(enabled) {
    const config = this._getConfig();
    config.autoStart = !!enabled;
    try {
      this._saveConfig(config);
    } catch (err) {
      this._fileLogger.write(`autoStart: falha ao salvar config: ${err.message}`);
    }
  }

  reconcileOnBoot() {
    if (!app.isPackaged) return;
    const state = this.getState();
    if (!state.settings) return;
    try {
      this._applyBootReconciliation(state);
    } catch (err) {
      this._fileLogger.write(`autoStart: falha ao reconciliar no boot: ${err.message}`);
    }
  }

  _applyBootReconciliation(state) {
    const config = this._getConfig();
    if (config.autoStart === undefined) {
      this._migrateUndefinedAutoStart(state, config);
      return;
    }
    if (config.autoStart === true && !state.bloqueado && !state.settings.openAtLogin) {
      this.apply(true);
      this._fileLogger.write('autoStart: reaplicado no boot com o caminho atual.');
    }
  }

  _migrateUndefinedAutoStart(state, config) {
    if (!state.existe) return;
    config.autoStart = true;
    this._saveConfig(config);
    this._fileLogger.write('autoStart: migrado para ativado (entrada existente no Windows).');
  }
}

/**
 * Manages the primary Electron BrowserWindow lifecycle and security boundaries.
 */
class WindowManager {
  constructor({ preloadPath, rendererHtmlPath, iconPath, getConfig, saveConfig, getEngine, getTray, isQuitting, setQuitting }) {
    this._preloadPath = preloadPath;
    this._rendererHtmlPath = rendererHtmlPath;
    this._iconPath = iconPath;
    this._getConfig = getConfig;
    this._saveConfig = saveConfig;
    this._getEngine = getEngine;
    this._getTray = getTray;
    this._isQuitting = isQuitting;
    this._setQuitting = setQuitting;
    this._win = null;
  }

  getWindow() {
    return this._win;
  }

  isMaximized() {
    return !!(this._win && !this._win.isDestroyed() && this._win.isMaximized());
  }

  send(channel, data) {
    if (!this._win || this._win.isDestroyed()) return;
    this._win.webContents.send(channel, data);
  }

  showAndFocus() {
    if (!this._win || this._win.isDestroyed()) return;
    this._win.show();
    this._win.focus();
  }

  minimize() {
    if (!this._win || this._win.isDestroyed()) return false;
    this._win.minimize();
    return true;
  }

  toggleMaximize() {
    if (!this._win || this._win.isDestroyed()) return false;
    if (this._win.isMaximized()) {
      this._win.unmaximize();
      return this._win.isMaximized();
    }
    this._win.maximize();
    return this._win.isMaximized();
  }

  close() {
    if (!this._win || this._win.isDestroyed()) return false;
    this._win.close();
    return true;
  }

  isMainFrameSender(event) {
    if (!this._win || this._win.isDestroyed()) return false;
    return event.sender === this._win.webContents && event.senderFrame === this._win.webContents.mainFrame;
  }

  create() {
    this._win = new BrowserWindow({
      width: 1040,
      height: 700,
      minWidth: 760,
      minHeight: 540,
      backgroundColor: '#070b12',
      title: brand.appName,
      icon: this._iconPath,
      frame: false,
      titleBarStyle: 'hidden',
      autoHideMenuBar: true,
      show: !process.argv.includes('--oculto'),
      webPreferences: {
        preload: this._preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this._configureWindowHandlers();
    return this._win;
  }

  _configureWindowHandlers() {
    this._win.loadFile(this._rendererHtmlPath);
    this._win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this._win.webContents.on('will-navigate', (event) => event.preventDefault());
    this._win.on('maximize', () => this._emitEngineState());
    this._win.on('unmaximize', () => this._emitEngineState());
    this._win.on('close', (event) => this._handleClose(event));
    this._registerScreenshotHook();
  }

  _emitEngineState() {
    const engine = this._getEngine();
    if (engine) engine._emit();
  }

  _handleClose(event) {
    if (this._isQuitting()) return;
    event.preventDefault();
    this._win.hide();
    this._showTrayBalloonOnce();
  }

  _showTrayBalloonOnce() {
    const config = this._getConfig();
    const tray = this._getTray();
    if (config.trayHintShown || !tray) return;
    tray.displayBalloon({
      title: brand.appName,
      content: 'Continua rodando na bandeja. A unidade segue montada.',
      iconType: 'info',
    });
    config.trayHintShown = true;
    this._saveConfig(config);
  }

  _registerScreenshotHook() {
    if (!process.env.TELEVAULT_SHOT || app.isPackaged) return;
    this._win.webContents.on('did-finish-load', () => this._scheduleScreenshotCapture());
  }

  _scheduleScreenshotCapture() {
    setTimeout(async () => {
      const image = await this._win.webContents.capturePage();
      fs.writeFileSync(process.env.TELEVAULT_SHOT, image.toPNG());
      this._setQuitting(true);
      app.exit(0);
    }, 2500);
  }
}

/**
 * Manages the Windows system tray icon and context menu.
 */
class TrayService {
  constructor({ iconPath, onOpen, onMount, onUnmount, onQuit }) {
    this._iconPath = iconPath;
    this._onOpen = onOpen;
    this._onMount = onMount;
    this._onUnmount = onUnmount;
    this._onQuit = onQuit;
    this._tray = null;
  }

  getTray() {
    return this._tray;
  }

  create(initialState) {
    this._tray = new Tray(nativeImage.createFromPath(this._iconPath));
    this._tray.on('click', () => this._onOpen());
    this.update(initialState);
    return this._tray;
  }

  update(state) {
    if (!this._tray) return;
    const mounted = state && state.mounted;
    this._tray.setToolTip(mounted ? `${brand.appName} — unidade ${mounted.letter}: montada` : brand.appName);
    this._tray.setContextMenu(Menu.buildFromTemplate(this._buildMenuTemplate(state, mounted)));
  }

  _buildMenuTemplate(state, mounted) {
    const driveAction = mounted
      ? { label: `Abrir unidade ${mounted.letter}:`, click: () => shell.openPath(`${mounted.letter}:\\`) }
      : { label: 'Montar unidade', enabled: !!(state && state.status === 'conectado'), click: () => this._onMount() };
    const secondaryAction = mounted
      ? { label: 'Desmontar', click: () => this._onUnmount() }
      : { type: 'separator' };
    return [
      { label: `Abrir ${brand.appName}`, click: () => this._onOpen() },
      driveAction,
      secondaryAction,
      { type: 'separator' },
      { label: 'Sair', click: () => this._onQuit() },
    ];
  }
}

/**
 * Handles on-demand silent/passive WinFsp driver installation.
 */
class WinfspInstaller {
  constructor({ msiPath, getEngine }) {
    this._msiPath = msiPath;
    this._getEngine = getEngine;
    this._pendingPromise = null;
  }

  install() {
    if (winfspInstalled()) return Promise.resolve(true);
    if (!fs.existsSync(this._msiPath)) return Promise.resolve(false);
    if (this._pendingPromise) return this._pendingPromise;
    this._getEngine().log('Instalando o WinFsp (componente da unidade). Confirme a permissão do Windows...');
    this._pendingPromise = this._spawnInstaller().then((code) => this._finishInstall(code));
    return this._pendingPromise;
  }

  _spawnInstaller() {
    return new Promise((resolve) => {
      const msiexec = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe');
      const child = spawn(msiexec, ['/i', this._msiPath, '/passive', '/norestart'], { windowsHide: false });
      child.on('error', () => resolve(-1));
      child.on('exit', (code) => resolve(code));
    });
  }

  _finishInstall(code) {
    const installed = winfspInstalled();
    const engine = this._getEngine();
    const msg = installed
      ? 'WinFsp instalado: unidade sem limite de tamanho.'
      : `O WinFsp não foi instalado (código ${code}). A unidade vai funcionar no modo limitado.`;
    engine.log(msg);
    this._pendingPromise = null;
    engine._emit();
    return installed;
  }
}

/**
 * Validates relative drive paths and opens files or folders on the mounted drive.
 */
class DriveTargetOpener {
  constructor(getEngine, shellApi) {
    this._getEngine = getEngine;
    this._shell = shellApi;
  }

  async openFile(relPath) {
    const resolved = this._resolveDrivePath(relPath);
    if (!resolved.ok) return resolved;
    return this._runSafe(() => this._openFilePath(resolved.path));
  }

  openFolder(relPath) {
    const resolved = this._resolveDrivePath(relPath);
    if (!resolved.ok) return resolved;
    return this._runSafe(() => this._openFolderPath(resolved.path));
  }

  async _openFilePath(targetPath) {
    const errorMessage = await this._shell.openPath(targetPath);
    if (errorMessage) return { ok: false, error: errorMessage };
    return { ok: true };
  }

  _openFolderPath(targetPath) {
    this._shell.showItemInFolder(targetPath);
    return { ok: true };
  }

  async _runSafe(action) {
    try {
      return await action();
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  _resolveDrivePath(relPath) {
    const letter = this._getMountedLetter();
    if (!letter) return { ok: false, error: 'Unidade não está montada' };
    const segments = this._parseSafeSegments(relPath);
    if (!segments) return { ok: false, error: 'Caminho inválido' };
    const driveRoot = `${letter}:\\`;
    return { ok: true, path: path.win32.join(driveRoot, ...segments) };
  }

  _getMountedLetter() {
    const engine = this._getEngine();
    if (!engine || !engine.mounter) return null;
    return engine.mounter.letter || null;
  }

  _parseSafeSegments(relPath) {
    if (typeof relPath !== 'string') return null;
    const trimmed = relPath.trim();
    if (!trimmed) return null;
    const segments = trimmed.split(/[/\\]+/).filter(Boolean);
    if (segments.length === 0) return null;
    if (segments.includes('..')) return null;
    if (segments.some((seg) => seg.includes(':'))) return null;
    return segments;
  }
}

/**
 * Registers and dispatches authenticated IPC handlers for the renderer process.
 */
class IpcController {
  constructor({
    dataDir,
    portableDir,
    windowManager,
    autoStartService,
    winfspInstaller,
    autoUpdaterService,
    getEngine,
    getConfig,
    doMount,
  }) {
    this._dataDir = dataDir;
    this._portableDir = portableDir;
    this._windowManager = windowManager;
    this._autoStartService = autoStartService;
    this._winfspInstaller = winfspInstaller;
    this._autoUpdaterService = autoUpdaterService;
    this._getEngine = getEngine;
    this._getConfig = getConfig;
    this._doMount = doMount;
    this._pendingImport = null;
    this._driveTargetOpener = new DriveTargetOpener(getEngine, shell);
  }

  register() {
    this._registerVaultHandlers();
    this._registerAuthAndSyncHandlers();
    this._registerDriveAndOptionsHandlers();
    this._registerWindowAndAuditHandlers();
  }

  _wrap(handler) {
    return async (event, ...args) => {
      try {
        return await this._executeWrapped(event, handler, args);
      } catch (err) {
        return this._formatWrappedError(err);
      }
    };
  }

  async _executeWrapped(event, handler, args) {
    if (!this._windowManager.isMainFrameSender(event)) {
      throw new Error('Origem IPC não autorizada');
    }
    return { ok: true, data: await handler(...args) };
  }

  _formatWrappedError(err) {
    const message = ErrorTranslator.translate(err);
    const engine = this._getEngine();
    if (engine) engine.log('Erro:', message);
    return { ok: false, error: message };
  }

  _handle(channel, handler) {
    ipcMain.handle(channel, this._wrap(handler));
  }

  _registerVaultHandlers() {
    this._handle('estado', async () => this._getEngine().state());
    this._handle('salvarApi', ({ apiId, apiHash }) => this._getEngine().setApiCredentials(apiId, apiHash));
    this._handle('vaultConfigurar', (opts) => this._getEngine().vaultConfigurar(opts));
    this._handle('vaultDesbloquear', (opts) => this._getEngine().vaultDesbloquear(opts));
    this._handle('vaultBloquear', () => this._lockVault());
    this._handle('vaultTrocarSenha', (opts) => this._getEngine().vaultTrocarSenha(opts));
    this._handle('vaultExportarChave', (opts) => this._exportVaultKey(opts));
    this._handle('vaultImportarChave', (opts) => this._importVaultKey(opts));
  }

  _registerAuthAndSyncHandlers() {
    this._handle('enviarCodigo', (phone) => this._getEngine().sendCode(phone));
    this._handle('entrar', (code) => this._getEngine().signIn(code));
    this._handle('senha', (pw) => this._getEngine().checkPassword(pw));
    this._handle('qrIniciar', () => this._startQrLogin());
    this._handle('qrCancelar', () => this._getEngine().cancelQr());
    this._handle('pararReconexao', () => this._getEngine().pararReconexao());
    this._handle('limparPrevias', () => this._getEngine().limparPrevias());
    this._handle('backup', () => this._getEngine().backupNow());
    this._handle('conversas', () => this._getEngine().listarConversas());
    this._handle('salvarSync', (opts) => this._getEngine().salvarSync(opts));
    this._handle('sincronizar', () => this._startSync());
    this._handle('verificarFaltantesSync', (opts) => this._getEngine().verificarFaltantesSync(opts));
    this._handle('buscarMudancas', () => this._getEngine().buscarMudancas());
    this._handle('reativarPasta', (key) => this._getEngine().reativarPasta(key));
    this._handle('sair', () => this._logout());
  }

  _registerDriveAndOptionsHandlers() {
    this._handle('montar', (letter) => this._doMount(letter));
    this._handle('desmontar', () => this._getEngine().unmount());
    this._handle('instalarWinfsp', () => this._installWinfspAndRemount());
    this._handle('abrirUnidade', () => this._openMountedDrive());
    ipcMain.handle('openDriveFile', (event, relPath) => this._handleDriveTarget(event, () => this._driveTargetOpener.openFile(relPath)));
    ipcMain.handle('openDriveFolder', (event, relPath) => this._handleDriveTarget(event, () => this._driveTargetOpener.openFolder(relPath)));
    this._handle('letras', () => this._getEngine().refreshLetters());
    this._handle('abrirDados', () => shell.openPath(this._dataDir));
    this._handle('opcoes', () => this._getFullOptions());
    this._handle('salvarOpcoes', (opts) => this._saveOptions(opts));
  }

  _registerWindowAndAuditHandlers() {
    this._handle('winMinimize', () => this._windowManager.minimize());
    this._handle('winMaximize', () => this._windowManager.toggleMaximize());
    this._handle('winClose', () => this._windowManager.close());
    this._handle('verificarIntegridade', (opts) => this._getEngine().verificarIntegridade(opts));
    this._handle('criarCanalPasta', (name) => this._getEngine().criarCanalPasta(name));
    this._handle('limparHistoricoTransferencias', () => this._getEngine().limparHistoricoTransferencias());
    this._handle('exportarLogs', (opts) => this._exportLogs(opts));
    this._handle('auditoriaEventos', (opts) => this._getEngine().auditoriaEventos(opts));
    this._handle('auditoriaVerificar', (id) => this._getEngine().auditoriaVerificar(id));
    this._handle('auditoriaExportar', () => this._exportAudit());
    this._handle('checkForUpdates', () => this._checkForUpdates());
    this._handle('installUpdate', () => this._installUpdate());
  }

  _lockVault() {
    this._pendingImport = null;
    return this._getEngine().vaultBloquear();
  }

  _startQrLogin() {
    this._getEngine().startQr().catch((err) => this._windowManager.send('erro', ErrorTranslator.translate(err)));
    return true;
  }

  _startSync() {
    this._getEngine().sincronizar().catch((err) => this._windowManager.send('erro', ErrorTranslator.translate(err)));
    return true;
  }

  async _logout() {
    this._pendingImport = null;
    await this._getEngine().logout();
  }

  _openMountedDrive() {
    const letter = this._getEngine().mounter.letter;
    if (letter) shell.openPath(`${letter}:\\`);
  }

  _handleDriveTarget(event, action) {
    if (event && event.sender && !this._windowManager.isMainFrameSender(event)) {
      return { ok: false, error: 'Origem IPC não autorizada' };
    }
    return action();
  }

  async _installWinfspAndRemount() {
    const ok = await this._winfspInstaller.install();
    if (!ok) {
      throw new Error('O WinFsp não foi instalado. Tente de novo e clique em "Sim" quando o Windows pedir permissão.');
    }
    await this._remountIfFallbackMode();
    return true;
  }

  async _remountIfFallbackMode() {
    const engine = this._getEngine();
    if (!engine.mounter.letter || engine.mounter.mode === 'rclone') return;
    const letter = engine.mounter.letter;
    await engine.unmount();
    await this._doMount(letter);
  }

  _getFullOptions() {
    const login = this._autoStartService.getState();
    return {
      ...this._getEngine().opcoes(),
      autoStart: login.ativo,
      autoStartBloqueadoPeloWindows: login.bloqueado,
      portable: !!this._portableDir,
    };
  }

  _saveOptions(options = {}) {
    const remaining = this._syncAutoStartOption(options);
    this._getEngine().salvarOpcoes(remaining);
    return this._getFullOptions();
  }

  _syncAutoStartOption(options) {
    if (typeof options.autoStart !== 'boolean') return options;
    const { autoStart, ...remaining } = options;
    this._applyAutoStartChange(autoStart);
    return remaining;
  }

  _applyAutoStartChange(autoStart) {
    const current = this._autoStartService.getState();
    const changed = autoStart !== current.ativo;
    const reactivateBlocked = autoStart === true && current.bloqueado;
    if (changed || reactivateBlocked) {
      this._autoStartService.apply(autoStart);
      return;
    }
    const config = this._getConfig();
    if (config.autoStart !== autoStart) config.autoStart = autoStart;
  }

  async _exportVaultKey({ exportPassword } = {}) {
    const engine = this._getEngine();
    if (engine.vaultStatus() !== 'desbloqueado') {
      throw new Error('Desbloqueie o cofre antes de exportar a chave.');
    }
    const res = await dialog.showSaveDialog(this._windowManager.getWindow(), {
      title: 'Exportar chave do cofre',
      defaultPath: 'televault-chave.tvkey',
      filters: [{ name: 'Chave TeleVault', extensions: ['tvkey', 'json'] }],
    });
    if (res.canceled || !res.filePath) return { cancelled: true };
    const { json, encrypted } = await engine.vaultExportarPayload(exportPassword);
    fs.writeFileSync(res.filePath, json, 'utf8');
    return { cancelled: false, encrypted, fileName: path.basename(res.filePath) };
  }

  async _importVaultKey({ filePath, exportPassword, remember, cancel } = {}) {
    if (cancel === true) {
      this._pendingImport = null;
      return { cancelled: true };
    }
    const ready = await this._prepareImportPayload(filePath);
    if (!ready) return { cancelled: true };
    return this._executeImportPayload(filePath, exportPassword, remember);
  }

  async _prepareImportPayload(filePath) {
    if (filePath) {
      this._validatePendingImportPath(filePath);
      return true;
    }
    return this._selectImportKeyFile();
  }

  _validatePendingImportPath(filePath) {
    const valid = this._pendingImport && path.resolve(String(filePath)) === path.resolve(this._pendingImport.filePath);
    if (!valid) {
      throw new Error('Seleção de arquivo de chave inválida ou expirada. Escolha o arquivo novamente.');
    }
  }

  async _selectImportKeyFile() {
    const res = await dialog.showOpenDialog(this._windowManager.getWindow(), {
      title: 'Importar chave do cofre',
      properties: ['openFile'],
      filters: [{ name: 'Chave TeleVault', extensions: ['tvkey', 'json'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) {
      this._pendingImport = null;
      return false;
    }
    const chosenPath = res.filePaths[0];
    this._pendingImport = { filePath: chosenPath, rawText: this._readBoundedKeyFile(chosenPath) };
    return true;
  }

  _readBoundedKeyFile(chosenPath) {
    const fd = fs.openSync(chosenPath, 'r');
    try {
      return this._readFileDescriptorBounded(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  _readFileDescriptorBounded(fd) {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_KEY_FILE_BYTES) {
      this._pendingImport = null;
      throw new Error('Arquivo de chave muito grande ou inválido (máximo de 1 MB).');
    }
    return this._readExactBytes(fd, stats.size);
  }

  _readExactBytes(fd, totalSize) {
    const buffer = Buffer.alloc(totalSize);
    let offset = 0;
    while (offset < totalSize) {
      const bytesRead = fs.readSync(fd, buffer, offset, totalSize - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  }

  async _executeImportPayload(filePath, exportPassword, remember) {
    const { filePath: chosenPath, rawText } = this._pendingImport;
    try {
      const vault = await this._getEngine().vaultImportarPayload({ rawText, exportPassword, remember });
      this._pendingImport = null;
      return { cancelled: false, needPassword: false, vault };
    } catch (err) {
      return this._handleImportError(err, filePath, chosenPath);
    }
  }

  _handleImportError(err, filePath, chosenPath) {
    if (err && err.code === 'EXPORT_PASSWORD_REQUIRED') {
      return { cancelled: false, needPassword: true, filePath: chosenPath };
    }
    if (!filePath) this._pendingImport = null;
    throw err;
  }

  async _exportLogs({ conteudo, formato } = {}) {
    const ext = formato === 'json' ? 'json' : 'txt';
    const res = await dialog.showSaveDialog(this._windowManager.getWindow(), {
      title: 'Exportar logs',
      defaultPath: `televault-logs.${ext}`,
      filters: ext === 'json' ? [{ name: 'JSON', extensions: ['json'] }] : [{ name: 'Texto', extensions: ['txt', 'log'] }],
    });
    if (res.canceled || !res.filePath) return { cancelled: true };
    fs.writeFileSync(res.filePath, this._formatExportedLogs(conteudo, ext), 'utf8');
    return { cancelled: false, fileName: path.basename(res.filePath), filePath: res.filePath };
  }

  _formatExportedLogs(content, ext) {
    if (typeof content === 'string') return content;
    const engine = this._getEngine();
    if (ext === 'json') {
      return JSON.stringify({
        exportedAt: new Date().toISOString(),
        app: brand.appName,
        version: brand.appVersion,
        logs: engine.logLines,
      }, null, 2);
    }
    return engine.logLines.join('\n');
  }

  async _exportAudit() {
    const res = await dialog.showSaveDialog(this._windowManager.getWindow(), {
      title: 'Exportar auditoria criptográfica',
      defaultPath: 'televault-auditoria.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { cancelled: true };
    const data = this._getEngine().auditoriaEventos({ limit: 500 });
    fs.writeFileSync(res.filePath, this._formatAuditPayload(data), 'utf8');
    return { cancelled: false, fileName: path.basename(res.filePath), count: data.events.length };
  }

  _formatAuditPayload(data) {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      app: brand.appName,
      version: brand.appVersion,
      metrics: data.metrics,
      events: data.events,
    }, null, 2);
  }

  async _checkForUpdates() {
    await this._autoUpdaterService.checkForUpdates();
    return this._getEngine().state().updateStatus;
  }

  _installUpdate() {
    this._autoUpdaterService.installUpdate();
    return true;
  }
}

/**
 * Bootstraps Electron services, Engine, Window, Tray, and IPC lifecycle.
 */
class ApplicationBootstrap {
  constructor() {
    this._portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
    this._dataDir = this._resolveDataDir();
    this._rclonePath = this._resolveResource('rclone.exe');
    this._winfspMsi = this._resolveResource('winfsp.msi');
    this._iconPath = path.join(__dirname, 'assets', 'icon.ico');
    this._rendererHtmlPath = path.join(__dirname, 'renderer', 'index.html');
    this._engine = null;
    this._config = {};
    this._quitting = false;
    this._initServices();
  }

  _resolveDataDir() {
    const dir = this._portableDir
      ? path.join(this._portableDir, brand.dataFolderName)
      : path.join(app.getPath('userData'), 'dados');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  _resolveResource(filename) {
    if (app.isPackaged) return path.join(process.resourcesPath, 'vendor', filename);
    return path.join(__dirname, 'vendor', filename);
  }

  _initServices() {
    this._fileLogger = new FileLogger(path.join(this._dataDir, 'registro.log'));
    this._configStore = new ConfigStore({
      configFilePath: path.join(this._dataDir, 'config.json'),
      dataDir: this._dataDir,
      fileLogger: this._fileLogger,
    });
    this._autoStartService = new AutoStartService({
      fileLogger: this._fileLogger,
      getConfig: () => this._config,
      saveConfig: (c) => this._configStore.save(c),
    });
    this._autoUpdaterService = new AutoUpdaterService();
    this._initUiAndControlServices();
  }

  _initUiAndControlServices() {
    this._trayService = new TrayService({
      iconPath: this._iconPath,
      onOpen: () => this._windowManager.showAndFocus(),
      onMount: () => this.doMount(),
      onUnmount: () => this._engine.unmount(),
      onQuit: () => this.quitApp(),
    });
    this._windowManager = new WindowManager({
      preloadPath: path.join(__dirname, 'preload.js'),
      rendererHtmlPath: this._rendererHtmlPath,
      iconPath: this._iconPath,
      getConfig: () => this._config,
      saveConfig: (c) => this._configStore.save(c),
      getEngine: () => this._engine,
      getTray: () => this._trayService.getTray(),
      isQuitting: () => this._quitting,
      setQuitting: (v) => { this._quitting = v; },
    });
    this._winfspInstaller = new WinfspInstaller({ msiPath: this._winfspMsi, getEngine: () => this._engine });
    this._crashGuard = new CrashGuard({
      fileLogger: this._fileLogger,
      getEngine: () => this._engine,
      getWindow: () => this._windowManager.getWindow(),
      isQuitting: () => this._quitting,
      rendererHtmlPath: this._rendererHtmlPath,
    });
    this._ipcController = new IpcController({
      dataDir: this._dataDir,
      portableDir: this._portableDir,
      windowManager: this._windowManager,
      autoStartService: this._autoStartService,
      winfspInstaller: this._winfspInstaller,
      autoUpdaterService: this._autoUpdaterService,
      getEngine: () => this._engine,
      getConfig: () => this._config,
      doMount: (letter) => this.doMount(letter),
    });
  }

  start() {
    this._crashGuard.register();
    this._ipcController.register();
    app.whenReady().then(() => this._onReady());
    app.on('second-instance', () => this._windowManager.showAndFocus());
    app.on('before-quit', (event) => this._onBeforeQuit(event));
  }

  _onBeforeQuit(event) {
    if (this._quitting) return;
    event.preventDefault();
    this.quitApp();
  }

  async _onReady() {
    app.setAppUserModelId(brand.appId);
    this._config = this._configStore.load();
    this._createEngine();
    const resumePromise = this._startResume();
    this._windowManager.create();
    this._initUpdater();
    this._trayService.create(this._engine.state());
    this._autoStartService.reconcileOnBoot();
    this._engine.refreshLetters();
    await resumePromise;
    this._engine.refreshLetters();
  }

  _createEngine() {
    this._engine = new Engine({
      dataDir: this._dataDir,
      rclonePath: this._rclonePath,
      config: this._config,
      appVersion: app.getVersion(),
      canRememberKey: safeStorage.isEncryptionAvailable(),
      getWindowMaximized: () => this._windowManager.isMaximized(),
      onIntegrityEvent: (ev) => this._windowManager.send('integridade', ev),
      saveConfig: (c) => { this._config = c; this._configStore.save(c); },
      log: (line) => { console.log(line); this._fileLogger.write(line); },
      onState: (s) => { this._windowManager.send('estado', s); this._trayService.update(s); },
    });
    this._engine.onLoggedIn = () => this._handleLoggedIn();
  }

  _handleLoggedIn() {
    if (this._engine.config.autoMount === false || this._engine.vaultStatus() !== 'desbloqueado') return;
    this.doMount().then(() => this._engine.refreshLetters()).catch(() => {});
  }

  _startResume() {
    return this._engine.resume().catch((err) => {
      this._engine.log('Não reconectou:', err.message);
      return false;
    });
  }

  _initUpdater() {
    this._autoUpdaterService.initialize({
      app,
      Notification,
      log: (...args) => this._engine.log(...args),
      onStatus: (status) => this._engine.setUpdateStatus(status),
    });
  }

  async doMount(letter) {
    if (this._engine.mounter.letter) return this._engine.state();
    await this._ensureWinfspPrompted();
    return this._mountEngine(letter);
  }

  async _ensureWinfspPrompted() {
    if (winfspInstalled() || this._config.winfspPerguntado) return;
    this._config.winfspPerguntado = true;
    this._configStore.save(this._config);
    await this._winfspInstaller.install();
  }

  async _mountEngine(letter) {
    try {
      return await this._engine.mount(letter);
    } catch (err) {
      this._engine.log('Erro ao montar:', err.message);
      throw err;
    }
  }

  async quitApp() {
    const shouldAbort = await this._confirmQuitIfBusy();
    if (shouldAbort) return;
    this._quitting = true;
    await this._shutdownEngineSafely();
    app.quit();
  }

  async _confirmQuitIfBusy() {
    if (!this._isTransferActive()) return false;
    const result = await dialog.showMessageBox(this._windowManager.getWindow(), {
      type: 'warning',
      buttons: ['Esperar', 'Sair mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      title: 'Envio em andamento',
      message: 'Há arquivos sendo enviados ao Telegram. Se sair agora, eles serão reenviados na próxima vez que a unidade for montada.',
    });
    return result.response === 0;
  }

  _isTransferActive() {
    if (!this._engine || !this._engine.server) return false;
    return [...this._engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  }

  async _shutdownEngineSafely() {
    try {
      await this._engine.shutdown();
    } catch {}
  }
}

new ApplicationBootstrap().start();
