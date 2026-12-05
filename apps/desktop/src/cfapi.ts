// TeleVault Cloud Files API (CfApi) integration for Windows SyncRoot and Placeholders.
// Communicates with televault-cfapi.exe sidecar via NamedPipe 'televault-cfapi'.

import fs = require('fs');
import path = require('path');
import http = require('node:http');
import { spawn, ChildProcess } from 'child_process';
import type { IndexStore as TypedIndexStore, IndexNode, IndexPart } from './index-store/index-store';
import type { TelegramStorage } from './telegram';
import type { DriveServer } from './webdav/server';

const PIPE_NAME = '\\\\.\\pipe\\televault-cfapi';
const SYNC_ROOT_ID = 'TeleVaultSyncRoot';
const SYNC_ROOT_DISPLAY = 'TeleVault';

export interface CfApiConfig {
  syncRootPath: string;
  driveServer: DriveServer;
  telegramStorage: TelegramStorage;
  indexStore: TypedIndexStore;
  log: (...args: unknown[]) => void;
  onProgress?: (event: CfApiProgressEvent) => void;
  onStatus?: (event: CfApiStatusEvent) => void;
}

export interface CfApiProgressEvent {
  type: 'hydrate' | 'dehydrate' | 'pin' | 'unpin';
  path: string;
  bytesDone: number;
  bytesTotal: number;
}

export interface CfApiStatusEvent {
  path: string;
  state: 'pinned' | 'hydrated' | 'dehydrated' | 'error';
  message?: string;
}

export interface PlaceholderInfo {
  path: string;
  size: number;
  encSize: number;
  fileId: string;
  partIndex: number;
  chunkSize: number; // 20 MiB / 100 MiB / legacy 1.8 GB
  isPartial: boolean;
  blockIndex: number;
}

/** Manages Cloud Files API synchronization root and placeholders. */
export class CfApiManager {
  private readonly config: CfApiConfig;
  private sidecar: ChildProcess | null = null;
  private readonly pendingRequests = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private requestId = 0;
  private isReady = false;

  constructor(config: CfApiConfig) {
    this.config = config;
  }

  /** Start sidecar and register SyncRoot. */
  async start(): Promise<void> {
    await this.launchSidecar();
    await this.waitForReady(5000);
    await this.registerSyncRoot();
    this.config.log('CfApi manager started, SyncRoot registered');
  }

  /** Launch televault-cfapi.exe sidecar process. */
  private async launchSidecar(): Promise<void> {
    const exePath = this.resolveSidecarPath();
    if (!fs.existsSync(exePath)) {
      throw new Error(`Sidecar not found: ${exePath}`);
    }
    this.sidecar = spawn(exePath, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.sidecar.stdout?.on('data', (data: Buffer) => this.handleSidecarMessage(data));
    this.sidecar.on('exit', (code) => {
      this.config.log(`CfApi sidecar exited with code ${code}`);
      this.isReady = false;
    });
    this.sidecar.on('error', (err) => {
      this.config.log(`CfApi sidecar error: ${err.message}`);
    });
  }

  /**
   * Packaged Electron runs from inside app.asar, but extraResources are copied
   * to <resources>/vendor. Prefer the unpacked install layout, fall back to the
   * repo layout used in development.
   */
  private resolveSidecarPath(): string {
    const rel = path.join('vendor', 'televault-cfapi', 'bin', 'televault-cfapi.exe');
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const packaged = resourcesPath ? path.join(resourcesPath, rel) : null;
    // ponytail: resourcesPath exists for packaged builds; dev keeps __dirname/../vendor.
    const candidates = [packaged, path.join(__dirname, '..', rel)];
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
    return packaged ?? path.join(__dirname, '..', rel);
  }

  /**
   * Icon the shell shows for the sync root. The product icon ships as an
   * extraResource; fall back to shell32 only when it is missing, so a broken
   * install still registers instead of failing outright.
   */
  private resolveIconResource(): string {
    const rel = path.join('assets', 'icon.ico');
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidates = [
      resourcesPath ? path.join(resourcesPath, rel) : null,
      path.join(__dirname, '..', rel),
    ];
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return `${candidate},0`;
    }
    return '%SystemRoot%\\System32\\shell32.dll,0';
  }

  /** Handle JSON messages from sidecar. */
  private handleSidecarMessage(data: Buffer): void {
    const lines = data.toString().trim().split('\n');
    for (const line of lines) {
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.ready) {
          this.isReady = true;
          this.config.log(`CfApi sidecar ready: ${JSON.stringify(msg)}`);
        } else if (msg.id !== undefined) {
          const pending = this.pendingRequests.get(msg.id);
          if (pending) {
            this.pendingRequests.delete(msg.id);
            if (msg.ok) pending.resolve(msg.result);
            else pending.reject(new Error(msg.error || 'Sidecar error'));
          }
        } else if (msg.progress) {
          this.config.onProgress?.(msg.progress);
        } else if (msg.status) {
          this.config.onStatus?.(msg.status);
        }
      } catch (e) {
        this.config.log('Failed to parse sidecar message:', line, (e as Error).message);
      }
    }
  }

  /** Send command to sidecar and wait for response. Public so the runtime can forward in-sync state. */
  sendCommand(cmd: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.sidecar?.stdin?.writable) {
        reject(new Error('Sidecar not connected'));
        return;
      }
      const id = ++this.requestId;
      const payload = JSON.stringify({ id, ...cmd }) + '\n';
      this.pendingRequests.set(id, { resolve, reject });
      this.sidecar.stdin.write(payload);
      // Timeout after 30s
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Sidecar command timeout'));
        }
      }, 30000);
    });
  }

  /** Wait for sidecar readiness. */
  private async waitForReady(timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (!this.isReady && Date.now() - start < timeoutMs) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (!this.isReady) throw new Error('CfApi sidecar did not become ready');
  }

  /** Register SyncRoot with Windows Cloud Files API. */
  async registerSyncRoot(): Promise<void> {
    await this.sendCommand({
      action: 'registerSyncRoot',
      syncRootId: SYNC_ROOT_ID,
      displayName: SYNC_ROOT_DISPLAY,
      path: this.config.syncRootPath,
      driveServerUrl: `http://127.0.0.1:${this.config.driveServer.port}`,
      token: this.config.driveServer.token ?? '',
      iconResource: this.resolveIconResource(),
      hydrationPolicy: 'full',
      version: '1.0.0',
    });
  }

  /** Disconnect the running provider without removing its persistent OS registration. */
  async disconnectSyncRoot(): Promise<void> {
    await this.sendCommand({ action: 'disconnectSyncRoot', syncRootId: SYNC_ROOT_ID });
  }

  /** @deprecated Kept for callers compiled against the original prototype; this only disconnects. */
  async unregisterSyncRoot(): Promise<void> {
    await this.disconnectSyncRoot();
  }

  /**
   * Create placeholders for all files in IndexStore.
   *
   * One failure must not abort the rest: a single path with an odd character or
   * a missing parent used to reject the loop and leave the SyncRoot empty, while
   * the old code still logged "Created N placeholders" because it counted what
   * it had queued. Both are fixed: failures are collected and the log reports
   * what actually landed.
   */
  async createPlaceholdersFromIndex(): Promise<void> {
    const placeholders = this.buildPlaceholdersFromIndex();
    let created = 0;
    const failures: string[] = [];
    for (const ph of placeholders) {
      try {
        await this.createPlaceholder(ph);
        created++;
      } catch (err) {
        // Keep the first few messages; a thousand identical lines help nobody.
        if (failures.length < 5) failures.push(`${ph.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const failed = placeholders.length - created;
    this.config.log(`Placeholders: ${created}/${placeholders.length} criados${failed ? `, ${failed} falharam` : ''}`);
    if (failures.length) this.config.log(`Falhas: ${failures.join(' | ')}`);
  }

  /**
   * Create one filesystem placeholder per IndexStore file. Telegram's parts and
   * the 20/100 MiB or legacy 1.8 GiB boundaries are storage details; exposing
   * each part as a same-named placeholder would collide in NTFS. FETCH_DATA
   * uses the WebDAV Range endpoint, which already joins/decrypts those parts.
   */
  private buildPlaceholdersFromIndex(): PlaceholderInfo[] {
    const result: PlaceholderInfo[] = [];
    for (const node of this.config.indexStore.nodes.values()) {
      if (node.type !== 'file' || !node.parts?.length) continue;
      const size = node.size || node.parts.reduce((sum, part) => sum + (part.size || 0), 0);
      const encSize = node.parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
      const policy = this.determineChunkSizes(size);
      result.push({
        // Sidecar paths are relative to the SyncRoot and also form the WebDAV path.
        path: node.path.replace(/^[\\/]+/, ''),
        size,
        encSize,
        fileId: node.fileId ?? node.path,
        partIndex: 0,
        chunkSize: policy.bodyChunk || size,
        isPartial: size > policy.legacyThreshold,
        blockIndex: 0,
      });
    }
    return result;
  }

  private determineChunkSizes(fileSize: number): { headChunk: number; bodyChunk: number; tailChunk: number; legacyThreshold: number } {
    // Legacy threshold: 1.8 GB (old format used single message up to this size)
    const legacyThreshold = 1800 * 1024 * 1024;
    if (fileSize <= legacyThreshold) {
      return { headChunk: fileSize, bodyChunk: 0, tailChunk: 0, legacyThreshold };
    }
    // Modern chunking: 20 MiB head/tail, 100 MiB body
    return {
      headChunk: 20 * 1024 * 1024,
      bodyChunk: 100 * 1024 * 1024,
      tailChunk: 20 * 1024 * 1024,
      legacyThreshold,
    };
  }

  /** Create a single placeholder via sidecar. */
  private async createPlaceholder(ph: PlaceholderInfo): Promise<void> {
    await this.sendCommand({
      action: 'createPlaceholder',
      path: ph.path,
      fileId: ph.fileId,
      partIndex: ph.partIndex,
      blockIndex: ph.blockIndex,
      size: ph.size,
      encSize: ph.encSize,
      chunkSize: ph.chunkSize,
    });
  }

  /**
   * Fetch a plaintext byte range through DriveServer. The server owns Telegram
   * part stitching and decryption; the sidecar uses the same loopback Range API.
   */
  async hydrateRange(fileId: string, _partIndex: number, _blockIndex: number, offset: number, length: number): Promise<Buffer> {
    const node = [...this.config.indexStore.nodes.values()].find(
      (candidate) => candidate.type === 'file' && candidate.fileId === fileId,
    );
    if (!node) throw new Error(`File not found in IndexStore: ${fileId}`);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new Error('Invalid Fetch Data range');
    }
    if (length === 0) return Buffer.alloc(0);
    if (!this.config.driveServer.port) throw new Error('DriveServer is not listening');

    const remotePath = node.path.split('/').map(encodeURIComponent).join('/');
    const url = new URL(remotePath.startsWith('/') ? remotePath : `/${remotePath}`, `http://127.0.0.1:${this.config.driveServer.port}`);
    const headers: http.OutgoingHttpHeaders = { Range: `bytes=${offset}-${offset + length - 1}` };
    const token = this.config.driveServer.token;
    if (token) headers.Authorization = `Bearer ${token}`;

    return new Promise<Buffer>((resolve, reject) => {
      const request = http.get(url, { headers, timeout: 60_000 }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
        response.on('error', reject);
        response.on('end', () => {
          const body = Buffer.concat(chunks);
          if (response.statusCode !== 206) {
            reject(new Error(`DriveServer Range request failed: HTTP ${response.statusCode ?? 0}`));
            return;
          }
          if (body.length !== length) {
            reject(new Error(`DriveServer returned ${body.length} bytes for ${length}-byte range`));
            return;
          }
          resolve(body);
        });
      });
      request.on('timeout', () => request.destroy(new Error('DriveServer Range request timed out')));
      request.on('error', reject);
    });
  }

  /** Dehydrate (free space) a placeholder range. */
  async dehydrateRange(path: string, offset: number, length: number): Promise<void> {
    await this.sendCommand({
      action: 'dehydrate',
      path,
      offset,
      length,
    });
  }

  /** Pin (always keep) a file. */
  async pinFile(path: string): Promise<void> {
    await this.sendCommand({
      action: 'pin',
      path,
    });
  }

  /** Unpin a file. */
  async unpinFile(path: string): Promise<void> {
    await this.sendCommand({
      action: 'unpin',
      path,
    });
  }

  /** Update placeholder status (for shell icons). */
  async updatePlaceholderStatus(path: string, state: 'pinned' | 'hydrated' | 'dehydrated'): Promise<void> {
    await this.sendCommand({
      action: 'updateStatus',
      path,
      state,
    });
  }

  /** Shutdown the callback connection and sidecar; the OS registration persists. */
  async shutdown(): Promise<void> {
    if (this.sidecar) {
      try {
        await this.disconnectSyncRoot();
      } catch (e) {
        this.config.log('Error disconnecting SyncRoot:', (e as Error).message);
      }
      this.sidecar.kill();
      this.sidecar = null;
    }
    this.isReady = false;
  }
}

export function createCfApiManager(config: CfApiConfig): CfApiManager {
  return new CfApiManager(config);
}