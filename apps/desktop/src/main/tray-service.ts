'use strict';
// System tray service: icon, tooltip, context menu.
import { Tray, Menu, nativeImage } from 'electron';
import { join } from 'node:path';
import brand = require('../brand');

export interface TrayMountStatus {
  mounted: boolean;
  /** 'rclone' (letter) | 'cfapi' (native SyncRoot) | null */
  mode: string | null;
  /** SyncRoot folder when the native provider is running. */
  syncRootPath?: string | null;
}

export class TrayService {
  private tray: Tray | null = null;
  private onOpen: () => void;
  private onMount: () => void;
  private onUnmount: () => void;
  private onQuit: () => void;
  private status: TrayMountStatus = { mounted: false, mode: null, syncRootPath: null };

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
    this.updateMenu();
    this.tray.on('double-click', () => this.onOpen());
  }

  /** Update mount/SyncRoot state and refresh tooltip + menu labels. */
  setStatus(status: TrayMountStatus): void {
    this.status = status;
    this.updateMenu();
  }

  setMounted(mounted: boolean): void {
    this.setStatus({ ...this.status, mounted });
  }

  private _statusLabel(): string {
    if (!this.status.mounted) return 'Desmontado';
    return this.status.mode === 'cfapi' ? 'Sincronizado (nativo)' : 'Montado (letra)';
  }

  private updateMenu(): void {
    if (!this.tray) return;
    const { mounted, mode, syncRootPath } = this.status;
    const tooltip = `${brand.appName} — ${this._statusLabel()}`;
    this.tray.setToolTip(tooltip);

    const items: Parameters<typeof Menu.buildFromTemplate>[0] = [
      { label: 'Abrir', click: () => this.onOpen() },
      { type: 'separator' },
      { label: `Status: ${this._statusLabel()}`, enabled: false },
    ];
    if (mounted && mode === 'cfapi' && syncRootPath) {
      items.push({ label: syncRootPath, enabled: false });
    }
    items.push(
      { type: 'separator' },
      { label: mounted ? 'Desmontar' : 'Montar', click: () => (mounted ? this.onUnmount() : this.onMount()) },
      { type: 'separator' },
      { label: 'Sair', click: () => this.onQuit() },
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}