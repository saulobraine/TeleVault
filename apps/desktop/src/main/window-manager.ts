'use strict';
// Window manager: create, position, state persistence.
import { BrowserWindow, screen, shell } from 'electron';
import { join } from 'node:path';
import brand = require('../brand');
import type { Engine } from '../engine';

/** Persisted window geometry. */
interface WindowState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized?: boolean;
}

export class WindowManager {
  private engine: Engine;
  private mainWindow: BrowserWindow | null = null;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  create(): BrowserWindow {
    const state = this.engine.config.windowState as WindowState | null | undefined;
    const primaryDisplay = screen.getPrimaryDisplay();
    const { width, height } = primaryDisplay.workAreaSize;

    this.mainWindow = new BrowserWindow({
      x: state?.x ?? Math.round((width - 1100) / 2),
      y: state?.y ?? Math.round((height - 700) / 2),
      width: state?.width ?? 1100,
      height: state?.height ?? 700,
      minWidth: 900,
      minHeight: 600,
      show: false,
      title: brand.appName,
      icon: join(__dirname, '..', '..', '..', 'assets', 'icon.png'),
      webPreferences: {
        preload: join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        sandbox: false,
      },
    });

    if (state?.maximized) this.mainWindow.maximize();

    this.mainWindow.on('ready-to-show', () => {
      this.mainWindow?.show();
      if (state?.maximized) this.mainWindow?.maximize();
    });

    this.mainWindow.on('close', (e) => {
      if (!this.engine.config.closeToTray) return;
      e.preventDefault();
      this.mainWindow?.hide();
    });

    this.mainWindow.on('maximize', () => this.saveState());
    this.mainWindow.on('unmaximize', () => this.saveState());
    this.mainWindow.on('resize', () => this.saveState());
    this.mainWindow.on('move', () => this.saveState());

    this.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      // Block external navigation to comply with zero redirecionamentos
      return { action: 'deny' };
    });

    return this.mainWindow;
  }

  load(url: string): Promise<void> {
    return this.mainWindow?.loadURL(url) as Promise<void>;
  }

  getWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  show(): void {
    this.mainWindow?.show();
    this.mainWindow?.focus();
  }

  hide(): void {
    this.mainWindow?.hide();
  }

  isVisible(): boolean {
    return this.mainWindow?.isVisible() ?? false;
  }

  isMaximized(): boolean {
    return this.mainWindow?.isMaximized() ?? false;
  }

  private saveState(): void {
    if (!this.mainWindow) return;
    const bounds = this.mainWindow.getBounds();
    this.engine.config.windowState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized: this.mainWindow.isMaximized(),
    };
    this.engine.saveConfig(this.engine.config);
  }
}