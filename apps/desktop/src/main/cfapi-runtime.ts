'use strict';
// CfApi runtime wiring: builds the sidecar manager, the WebDAV bridge and the watcher.

import * as fs from 'fs';
import * as path from 'path';
import type { Engine } from '../engine';
import { CfApiManager } from '../cfapi';
import { CfApiLifecycle } from '../cfapi/lifecycle';
import { CfApiRemoteBridge } from '../cfapi/upload-bridge';
import { createWatchFs } from '../cfapi/watch-fs';
import * as brand from '../brand';

export interface CfApiRuntimeConfig {
  /** Absolute NTFS folder Windows shows as the synced folder. */
  syncRootPath: string;
  log: (...args: unknown[]) => void;
  onStateChange?: () => void;
}

/**
 * Single source of truth for the SyncRoot folder. Must match build/installer.nsh,
 * which registers `$APPDATA\TeleVault`. Callers must not pass their own base:
 * a second spelling of this path is what made the installer and the runtime
 * disagree before.
 */
export function defaultSyncRootPath(): string {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  // Must NOT be brand.rootDisplayName ("TeleVault"): on NTFS that is the SAME
  // folder as the app's own APPDATA/televault directory, which holds dados/,
  // logs/ and config. Registering it as a SyncRoot made the watcher observe the
  // app's own log file and loop on "placeholder path must be relative".
  // A nested folder keeps the sync folder and the app data apart.
  return path.join(appData, brand.rootDisplayName, 'SyncRoot');
}

/**
 * Owns the CfApi sidecar and its watcher. Every failure is contained: the
 * rclone mount is the fallback and must never be taken down by CfApi.
 */
export class CfApiRuntime {
  private readonly _engine: Engine;
  private readonly _cfg: CfApiRuntimeConfig;
  private _manager: CfApiManager | null = null;
  private _lifecycle: CfApiLifecycle | null = null;
  private _running = false;

  constructor(engine: Engine, cfg: CfApiRuntimeConfig) {
    this._engine = engine;
    this._cfg = cfg;
  }

  get running(): boolean {
    return this._running;
  }

  get syncRootPath(): string {
    return this._cfg.syncRootPath;
  }

  async start(): Promise<boolean> {
    if (this._running) return true;
    if (process.platform !== 'win32') return false;
    const server = this._engine.server;
    if (!server) return false;

    try {
      fs.mkdirSync(this._cfg.syncRootPath, { recursive: true });

      const manager = new CfApiManager({
        syncRootPath: this._cfg.syncRootPath,
        driveServer: server,
        telegramStorage: this._engine.tg as never,
        indexStore: this._engine.index as never,
        log: this._cfg.log,
      });
      await manager.start();
      await manager.createPlaceholdersFromIndex();
      this._manager = manager;

      // The bridge speaks plain WebDAV to the loopback server and forwards
      // in-sync state to the sidecar through the manager's own command channel.
      const bridge = new CfApiRemoteBridge({
        syncRootPath: this._cfg.syncRootPath,
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: server.token ?? '',
        send: (cmd) => manager.sendCommand(cmd),
        log: this._cfg.log,
      });

      this._lifecycle = new CfApiLifecycle({
        syncRootPath: this._cfg.syncRootPath,
        fs: createWatchFs() as never,
        uploads: bridge,
        placeholders: bridge,
        log: this._cfg.log,
      });
      this._lifecycle.start();
      this._running = true;
      this._cfg.log(`CfApi ativo: observando ${this._cfg.syncRootPath}`);
      this._cfg.onStateChange?.();
      return true;
    } catch (err) {
      this._cfg.log('CfApi indisponível, mantendo o modo rclone:', err instanceof Error ? err.message : String(err));
      await this.stop();
      return false;
    }
  }

  async stop(): Promise<void> {
    this._running = false;
    try {
      this._lifecycle?.stop();
    } catch {
      // Shutdown is best-effort.
    }
    this._lifecycle = null;
    try {
      await this._manager?.disconnectSyncRoot();
    } catch {
      // The sidecar may already be gone.
    }
    this._manager = null;
    this._cfg.onStateChange?.();
  }
}
