'use strict';

import { WinRegBackend } from './navigation-pane';
import type { RegistryBackend } from './navigation-pane';

export const SHELL_EXT_CLSIDS = {
  contextMenu: '{A1B2C3D4-7E1E-4A01-9001-000000000001}',
  thumbnailProvider: '{A1B2C3D4-7E1E-4A01-9001-000000000002}',
  overlaySynced: '{A1B2C3D4-7E1E-4A01-9001-000000000003}',
  overlaySyncing: '{A1B2C3D4-7E1E-4A01-9001-000000000004}',
  overlayError: '{A1B2C3D4-7E1E-4A01-9001-000000000005}',
  customStateProvider: '{A1B2C3D4-7E1E-4A01-9001-000000000006}',
} as const;

export interface ShellExtRegisterOptions {
  dllPath: string;
  syncRootId: string;
  enableOverlays?: boolean;
}

export class ShellExtRegistrar {
  private readonly _reg: RegistryBackend;

  constructor(reg: RegistryBackend = new WinRegBackend()) {
    this._reg = reg;
  }

  async register(opts: ShellExtRegisterOptions): Promise<void> {
    for (const clsid of Object.values(SHELL_EXT_CLSIDS)) {
      const inProc = `HKCU\\Software\\Classes\\CLSID\\${clsid}\\InProcServer32`;
      await this._reg.setString(inProc, '', opts.dllPath);
      await this._reg.setString(inProc, 'ThreadingModel', 'Apartment');
    }

    await this._reg.setString('HKCU\\Software\\Classes\\*\\shellex\\ContextMenuHandlers\\TeleVault', '', SHELL_EXT_CLSIDS.contextMenu);
    await this._reg.setString('HKCU\\Software\\Classes\\Directory\\shellex\\ContextMenuHandlers\\TeleVault', '', SHELL_EXT_CLSIDS.contextMenu);

    if (opts.enableOverlays) {
      const overlayBase = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ShellIconOverlayIdentifiers';
      await this._reg.setString(`${overlayBase}\\  TeleVaultSynced`, '', SHELL_EXT_CLSIDS.overlaySynced);
      await this._reg.setString(`${overlayBase}\\  TeleVaultSyncing`, '', SHELL_EXT_CLSIDS.overlaySyncing);
      await this._reg.setString(`${overlayBase}\\  TeleVaultError`, '', SHELL_EXT_CLSIDS.overlayError);
    }

    const syncMgr = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\${opts.syncRootId}`;
    await this._reg.setString(`${syncMgr}\\ThumbnailProvider`, '', SHELL_EXT_CLSIDS.thumbnailProvider);
    await this._reg.setString(`${syncMgr}\\CustomStateHandler`, '', SHELL_EXT_CLSIDS.customStateProvider);
  }

  async unregister(opts: { syncRootId: string }): Promise<void> {
    for (const clsid of Object.values(SHELL_EXT_CLSIDS)) {
      await this._reg.deleteTree(`HKCU\\Software\\Classes\\CLSID\\${clsid}`);
    }
    await this._reg.deleteTree('HKCU\\Software\\Classes\\*\\shellex\\ContextMenuHandlers\\TeleVault');
    await this._reg.deleteTree('HKCU\\Software\\Classes\\Directory\\shellex\\ContextMenuHandlers\\TeleVault');
    const overlayBase = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ShellIconOverlayIdentifiers';
    await this._reg.deleteTree(`${overlayBase}\\  TeleVaultSynced`);
    await this._reg.deleteTree(`${overlayBase}\\  TeleVaultSyncing`);
    await this._reg.deleteTree(`${overlayBase}\\  TeleVaultError`);
    const syncMgr = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\${opts.syncRootId}`;
    await this._reg.deleteTree(`${syncMgr}\\ThumbnailProvider`);
    await this._reg.deleteTree(`${syncMgr}\\CustomStateHandler`);
  }
}
