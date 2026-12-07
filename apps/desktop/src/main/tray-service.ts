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
    // Compilation preserves src/main; packaged assets live at app.asar/assets.
    const iconPath = join(__dirname, '..', '..', 'assets', 'icon.png');
    const sourceIcon = nativeImage.createFromPath(iconPath);
    const icon = sourceIcon.resize({ width: 16, height: 16 });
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

  private _isNative(): boolean {
    return this.status.mode === 'cfapi';
  }

  private _statusLabel(): string {
    if (this._isNative()) {
      return this.status.mounted ? 'Sincronizado (Nativo)' : 'Desconectado (Nativo)';
    }
    return this.status.mounted ? 'Montado (letra)' : 'Desmontado';
  }

  private _tooltipText(): string {
    const base = `${brand.appName} — ${this._statusLabel()}`;
    if (!this.status.mounted || !this._isNative() || !this.status.syncRootPath) return base;
    return `${base} (${this.status.syncRootPath})`;
  }

  private _toggleActionLabel(): string {
    if (this._isNative()) {
      return this.status.mounted ? 'Desconectar' : 'Conectar';
    }
    return this.status.mounted ? 'Desmontar' : 'Montar';
  }

  private _handleToggleMount(): void {
    if (this.status.mounted) {
      this.onUnmount();
      return;
    }
    this.onMount();
  }

  private _buildMenuTemplate(): Parameters<typeof Menu.buildFromTemplate>[0] {
    const items: Parameters<typeof Menu.buildFromTemplate>[0] = [
      { label: 'Abrir', click: () => this.onOpen() },
      { type: 'separator' },
      { label: `Status: ${this._statusLabel()}`, enabled: false },
    ];
    if (this._isNative() && this.status.syncRootPath) {
      items.push({ label: `Pasta: ${this.status.syncRootPath}`, enabled: false });
    }
    items.push(
      { type: 'separator' },
      { label: this._toggleActionLabel(), click: () => this._handleToggleMount() },
      { type: 'separator' },
      { label: 'Sair', click: () => this.onQuit() },
    );
    return items;
  }

  private updateMenu(): void {
    if (!this.tray) return;
    this.tray.setToolTip(this._tooltipText());
    this.tray.setContextMenu(Menu.buildFromTemplate(this._buildMenuTemplate()));
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}