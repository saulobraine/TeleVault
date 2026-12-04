'use strict';
// Application bootstrap: single-instance enforcement, config directory, Engine wiring, IPC registration.

import { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { Engine } from '../engine';
import { setupIpcHandlers } from './ipc/ipc-handlers';
import { AutoUpdaterService, initAutoUpdater } from '../updater';
import { DriveTargetOpener } from './drive-target-opener';
import { AutoStartService } from './auto-start-service';
import * as brand from '../brand';

const CONFIG_FILE_NAME = 'config.json';
const LOCAL_INDEX_FILE_NAME = 'index.json';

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

interface BootstrapConfig {
  dataDir: string;
  rclonePath: string;
  iconPath: string;
}

export class ApplicationBootstrap {
  private readonly _dataDir: string;
  private readonly _rclonePath: string;
  private readonly _iconPath: string;
  private _engine: Engine | null = null;
  public _mainWindow: BrowserWindow | null = null;
  private _autoUpdater: AutoUpdaterService | null = null;
  private _driveOpener: DriveTargetOpener | null = null;
  private _autoStart: AutoStartService | null = null;

  constructor(baseDir: string, engineCtor: typeof Engine) {
    this._dataDir = path.join(app.getPath('userData'), 'TeleVault');
    this._rclonePath = this._resolveRclonePath(baseDir);
    this._iconPath = this._resolveIconPath(baseDir);

    fs.mkdirSync(this._dataDir, { recursive: true });

    const configPath = path.join(this._dataDir, CONFIG_FILE_NAME);
    let config: Record<string, unknown> = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      // Ignore missing/invalid config
    }

    const saveConfig = (cfg: Record<string, unknown>): void => {
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    };

    const canRememberKey = this._canUseSafeStorage();

    this._engine = new engineCtor({
      dataDir: this._dataDir,
      rclonePath: this._rclonePath,
      config,
      saveConfig,
      log: (line: string) => console.log(line),
      canRememberKey,
      getWindowMaximized: () => this._mainWindow?.isMaximized() ?? false,
      onState: (state: unknown) => this._sendState(state),
      onIntegrityEvent: (evt: unknown) => this._mainWindow?.webContents.send('integridade', evt),
      appVersion: brand.appVersion,
    });

    this._driveOpener = new DriveTargetOpener(this._engine);
    this._autoStart = new AutoStartService();

    this._wireAppEvents();
    this._registerIpc();
  }

  private _resolveRclonePath(baseDir: string): string {
    return resolveRclonePath(baseDir);
  }

  private _resolveIconPath(baseDir: string): string {
    if (process.platform === 'linux') {
      const pngPath = path.join(baseDir, 'assets', 'icon.png');
      if (fs.existsSync(pngPath)) return pngPath;
    }
    return path.join(baseDir, 'assets', 'icon.ico');
  }

  private _canUseSafeStorage(): boolean {
    try {
      const { safeStorage } = require('electron');
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private _wireAppEvents(): void {
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });

    app.on('before-quit', async () => {
      if (this._engine) await this._engine.shutdown();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) this._createWindow();
    });

    app.on('second-instance', () => {
      if (this._mainWindow) {
        if (this._mainWindow.isMinimized()) this._mainWindow.restore();
        this._mainWindow.focus();
      }
    });
  }

  private _registerIpc(): void {
    if (!this._driveOpener) throw new Error('DriveTargetOpener not initialized');
    if (!this._autoStart) throw new Error('AutoStartService not initialized');
    if (!this._engine) throw new Error('Engine not initialized');
    setupIpcHandlers(ipcMain, this._engine, this._driveOpener, this._autoStart, this);
  }

  private _createWindow(): void {
    this._mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 900,
      minHeight: 600,
      icon: this._iconPath,
      show: false,
      titleBarStyle: process.platform === 'linux' ? 'hiddenInset' : 'default',
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });

    this._mainWindow.once('ready-to-show', () => {
      this._mainWindow?.show();
      if (process.env.NODE_ENV === 'development') {
        this._mainWindow?.webContents.openDevTools({ mode: 'detach' });
      }
    });

    this._mainWindow.on('closed', () => {
      this._mainWindow = null;
    });

    this._mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      // Block external navigation to comply with zero redirecionamentos
      return { action: 'deny' };
    });

    const indexPath = path.join(__dirname, '..', '..', 'renderer', 'index.html');
    this._mainWindow.loadFile(indexPath);
  }

  private _sendState(state: unknown): void {
    this._mainWindow?.webContents.send('estado', state);
  }

  async start(): Promise<void> {
    await app.whenReady();
    if (!this._mainWindow) this._createWindow();

    this._engine?.resume().catch((err: unknown) => {
      console.error('Falha ao retomar sessão:', err);
    });
    this._initAutoUpdater();
  }

  private _initAutoUpdater(): void {
    this._autoUpdater = new AutoUpdaterService();
    initAutoUpdater({
      app,
      Notification: require('electron').Notification,
      log: (line: string) => console.log('[updater]', line),
      onStatus: (status: { state: string; version: string | null; error: string | null }) => {
        this._engine?.setUpdateStatus(status);
      },
    });
  }
}