'use strict';
// CfApi runtime wiring: builds the sidecar manager, the WebDAV bridge and the watcher.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Engine } from '../engine';
import { CfApiManager } from '../cfapi';
import type { CfApiSidecarEvent } from '../cfapi';
import { CfApiLifecycle } from '../cfapi/lifecycle';
import type { SidecarLifecycleEvent } from '../cfapi/lifecycle';
import { CfApiRemoteBridge } from '../cfapi/upload-bridge';
import { createWatchFs } from '../cfapi/watch-fs';
import * as brand from '../brand';

export interface CfApiRuntimeConfig {
  /** Absolute NTFS folder Windows shows as the synced folder. */
  syncRootPath: string;
  log: (...args: unknown[]) => void;
  onStateChange?: () => void;
  onHydrationProgress?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationProgress' }>) => void;
  onHydrationError?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationError' }>) => void;
}

export interface DefaultSyncRootDeps {
  homedir?: () => string;
  appData?: string;
  existsSync?: (targetPath: string) => boolean;
  readdirSync?: (targetPath: string) => string[];
}

function hasDirectoryContent(
  directoryPath: string,
  existsSync: (targetPath: string) => boolean,
  readdirSync: (targetPath: string) => string[],
): boolean {
  if (!existsSync(directoryPath)) return false;
  try {
    return readdirSync(directoryPath).length > 0;
  } catch {
    return false;
  }
}

/**
 * Single source of truth for the SyncRoot folder. New installs use
 * `%USERPROFILE%\TeleVault`, while existing `%APPDATA%\TeleVault\SyncRoot`
 * folders that already contain data are preserved to avoid orphaning user data.
 */
export function defaultSyncRootPath(deps: DefaultSyncRootDeps = {}): string {
  const resolveHome = deps.homedir ?? os.homedir;
  const homeDir = resolveHome();
  const appData = deps.appData
    ?? (process.env.APPDATA || path.join(process.env.USERPROFILE || homeDir, 'AppData', 'Roaming'));
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readdirSync = deps.readdirSync ?? ((targetPath: string) => fs.readdirSync(targetPath));

  const legacyPath = path.join(appData, brand.rootDisplayName, 'SyncRoot');
  if (hasDirectoryContent(legacyPath, existsSync, readdirSync)) return legacyPath;

  return path.join(homeDir, brand.rootDisplayName);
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
  private _starting = false;
  private _stopRequested = false;
  private _startPromise: Promise<boolean> | null = null;

  constructor(engine: Engine, cfg: CfApiRuntimeConfig) {
    this._engine = engine;
    this._cfg = cfg;
  }

  get running(): boolean {
    return this._running;
  }

  get starting(): boolean {
    return this._starting;
  }

  get syncRootPath(): string {
    return this._cfg.syncRootPath;
  }

  setSyncRootPath(syncRootPath: string): void {
    this._cfg.syncRootPath = syncRootPath;
  }

  async start(): Promise<boolean> {
    if (this._running) return true;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._startImpl().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  private async _abortIfStopped(): Promise<boolean> {
    if (!this._stopRequested) return false;
    await this._cleanup();
    return true;
  }

  private _forwardLifecycleEvent(event: SidecarLifecycleEvent): void {
    void this._lifecycle?.handleSidecarEvent(event);
  }

  private async _bootRuntime(server: NonNullable<Engine['server']>): Promise<boolean> {
    fs.mkdirSync(this._cfg.syncRootPath, { recursive: true });
    const manager = new CfApiManager({
      syncRootPath: this._cfg.syncRootPath,
      driveServer: server,
      telegramStorage: this._engine.tg as never,
      indexStore: this._engine.index as never,
      log: this._cfg.log,
      onFileClosed: (event) => this._forwardLifecycleEvent(event),
      onDeleteCompleted: (event) => this._forwardLifecycleEvent(event),
      onRenameCompleted: (event) => this._forwardLifecycleEvent(event),
      onDehydrateCompleted: (event) => this._cfg.log(`Desidratação concluída: ${event.path}`),
      onHydrationProgress: (event) => this._cfg.onHydrationProgress?.(event),
      onHydrationError: (event) => {
        this._cfg.log(`Erro de hidratação (${event.path}): ${event.error}`);
        this._cfg.onHydrationError?.(event);
      },
    });
    await manager.start();
    this._manager = manager;
    if (await this._abortIfStopped()) return false;

    await manager.createPlaceholdersFromIndex();
    if (await this._abortIfStopped()) return false;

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
    return true;
  }

  private async _startImpl(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const server = this._engine.server;
    if (!server) return false;

    this._stopRequested = false;
    this._starting = true;
    this._cfg.onStateChange?.();

    try {
      return await this._bootRuntime(server);
    } catch (err) {
      this._cfg.log('CfApi indisponível, mantendo o modo rclone:', err instanceof Error ? err.message : String(err));
      await this._cleanup();
      return false;
    } finally {
      this._starting = false;
      this._cfg.onStateChange?.();
    }
  }

  private async _cleanup(): Promise<void> {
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
  }

  async stop(): Promise<void> {
    this._stopRequested = true;
    this._running = false;
    await this._cleanup();
    this._cfg.onStateChange?.();
  }
}
