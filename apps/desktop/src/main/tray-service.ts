'use strict';
// System tray service: icon, tooltip, context menu.
import { Tray, Menu, nativeImage } from 'electron';
import { join } from 'node:path';
import brand = require('../brand');

export class TrayService {
  private tray: Tray | null = null;
  private onOpen: () => void;
  private onMount: () => void;
  private onUnmount: () => void;
  private onQuit: () => void;
  private mounted = false;

  constructor(
    onOpen: () => void,
    onMount: () => void,
    onUnmount: () => void,
    onQuit: () => void
  ) {
    this.onOpen = onOpen;
    this.onMount = onMount;
    this.onUnmount = onUnmount;
    this.onQuit = onQuit;
  }

  create(): void {
    const iconPath = join(__dirname, '..', '..', '..', 'assets', 'icon.png');
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    this.tray = new Tray(icon);
    this.tray.setToolTip(brand.appName);
    this.tray.on('double-click', () => this.onOpen());
    this.updateMenu();
  }

  setMounted(mounted: boolean): void {
    this.mounted = mounted;
    this.updateMenu();
  }

  private updateMenu(): void {
    if (!this.tray) return;
    const menu = Menu.buildFromTemplate([
      { label: 'Abrir', click: () => this.onOpen() },
      { type: 'separator' },
      { label: this.mounted ? 'Desmontar' : 'Montar', click: () => this.mounted ? this.onUnmount() : this.onMount(), enabled: true },
      { type: 'separator' },
      { label: 'Sair', click: () => this.onQuit() },
    ]);
    this.tray.setContextMenu(menu);
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}