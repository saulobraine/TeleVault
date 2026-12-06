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

export interface FetchPlaceholderEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  creationTimeMs: number;
}

export type CfApiSidecarEvent =
  | { event: 'fileClosed'; path: string; modified?: boolean; deleted?: boolean }
  | { event: 'dehydrateCompleted'; path: string }
  | { event: 'deleteCompleted'; path: string; isDir?: boolean }
  | { event: 'renameCompleted'; fromPath: string; path: string; isDir?: boolean }
  | { event: 'hydrationProgress'; path: string; bytesDone: number; bytesTotal: number }
  | { event: 'hydrationError'; path: string; error: string; code?: string };

export interface CfApiConfig {
  syncRootPath: string;
  driveServer: DriveServer;
  telegramStorage: TelegramStorage;
  indexStore: TypedIndexStore;
  log: (...args: unknown[]) => void;
  onProgress?: (event: CfApiProgressEvent) => void;
  onStatus?: (event: CfApiStatusEvent) => void;
  onEvent?: (event: CfApiSidecarEvent) => void;
  onFileClosed?: (event: Extract<CfApiSidecarEvent, { event: 'fileClosed' }>) => void;
  onDehydrateCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'dehydrateCompleted' }>) => void;
  onDeleteCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'deleteCompleted' }>) => void;
  onRenameCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'renameCompleted' }>) => void;
  onHydrationProgress?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationProgress' }>) => void;
  onHydrationError?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationError' }>) => void;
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
  isDir?: boolean;
  size: number;
  encSize: number;
  fileId: string;
  partIndex: number;
  chunkSize: number; // 20 MiB / 100 MiB / legacy 1.8 GB
  isPartial: boolean;
  blockIndex: number;
  mtimeMs?: number;
  creationTimeMs?: number;
}

function normalizeIndexDir(rawDir: unknown): string {
  const cleaned = typeof rawDir === 'string'
    ? rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    : '';
  return cleaned ? `/${cleaned}` : '/';
}

/** Case-insensitive Windows wildcard matcher supporting `*` and `?`. */
export function matchesWildcardPattern(name: string, pattern: unknown): boolean {
  const trimmed = typeof pattern === 'string' ? pattern.trim() : '';
  if (!trimmed || trimmed === '*') return true;
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexSource = `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
  return new RegExp(regexSource, 'i').test(name);
}

function resolveNodeSize(node: IndexNode): number {
  if (node.type === 'dir') return 0;
  if (typeof node.size === 'number' && Number.isFinite(node.size)) return node.size;
  return (node.parts ?? []).reduce((sum, part) => sum + (part.size ?? 0), 0);
}

function toFetchPlaceholderEntry(node: IndexNode): FetchPlaceholderEntry {
  const name = node.path.split('/').filter(Boolean).pop() ?? '';
  const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) ? node.mtime : 0;
  const creationTimeMs = typeof node.ctime === 'number' && Number.isFinite(node.ctime) ? node.ctime : mtimeMs;
  return {
    name,
    isDir: node.type === 'dir',
    size: resolveNodeSize(node),
    mtimeMs,
    creationTimeMs,
  };
}

function readStringField(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

function readNumberField(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

function parseSidecarEvent(raw: Record<string, unknown>): CfApiSidecarEvent | null {
  const kind = typeof raw.event === 'string' ? raw.event : (typeof raw.type === 'string' ? raw.type : '');
  if (!kind) return null;
  if (kind === 'fileClosed') {
    return {
      event: 'fileClosed',
      path: readStringField(raw, ['path']),
      modified: raw.modified !== false,
      deleted: raw.deleted === true,
    };
  }
  if (kind === 'dehydrateCompleted') {
    return { event: 'dehydrateCompleted', path: readStringField(raw, ['path']) };
  }
  if (kind === 'deleteCompleted') {
    const base: Extract<CfApiSidecarEvent, { event: 'deleteCompleted' }> = {
      event: 'deleteCompleted',
      path: readStringField(raw, ['path']),
    };
    if (typeof raw.isDir === 'boolean') base.isDir = raw.isDir;
    return base;
  }
  if (kind === 'renameCompleted') {
    const base: Extract<CfApiSidecarEvent, { event: 'renameCompleted' }> = {
      event: 'renameCompleted',
      fromPath: readStringField(raw, ['fromPath', 'oldPath', 'from']),
      path: readStringField(raw, ['path', 'newPath', 'to']),
    };
    if (typeof raw.isDir === 'boolean') base.isDir = raw.isDir;
    return base;
  }
  if (kind === 'hydrationProgress') {
    return {
      event: 'hydrationProgress',
      path: readStringField(raw, ['path']),
      bytesDone: readNumberField(raw, ['bytesDone', 'completedBytes']),
      bytesTotal: readNumberField(raw, ['bytesTotal', 'totalBytes']),
    };
  }
  if (kind === 'hydrationError') {
    const base: Extract<CfApiSidecarEvent, { event: 'hydrationError' }> = {
      event: 'hydrationError',
      path: readStringField(raw, ['path']),
      error: readStringField(raw, ['error', 'message']) || 'Erro de hidratação',
    };
    if (typeof raw.code === 'string') base.code = raw.code;
    return base;
  }
  return null;
}

/** Manages Cloud Files API synchronization root and placeholders. */
export class CfApiManager {
  private readonly config: CfApiConfig;
  private sidecar: ChildProcess | null = null;
  private readonly pendingRequests = new Map<number, {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer?: NodeJS.Timeout;
  }>();
  private requestId = 0;
  private isReady = false;
  private stdoutBuffer = '';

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
    const proc = spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.attachSidecarListeners(proc);
  }

  /** Attach stdout, stderr, stdin error, and lifecycle listeners to a sidecar process. */
  attachSidecarListeners(proc: ChildProcess): void {
    this.sidecar = proc;
    proc.stdout?.on('data', (data: Buffer) => this.handleSidecarMessage(data));
    proc.stderr?.on('data', (data: Buffer) => this.handleSidecarStderr(data));
    proc.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? 'UNKNOWN';
      this.config.log(`CfApi sidecar stdin error (${code}): ${err.message}`);
      this.rejectAllPending(`Sidecar stdin error (${code}): ${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      this.config.log(`CfApi sidecar exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
      this.rejectAllPending(`Sidecar exited with code ${code ?? 'null'}`);
    });
    proc.on('close', (code) => {
      this.rejectAllPending(`Sidecar closed with code ${code ?? 'null'}`);
    });
    proc.on('error', (err) => {
      this.config.log(`CfApi sidecar error: ${err.message}`);
      this.rejectAllPending(`Sidecar error: ${err.message}`);
    });
  }

  private handleSidecarStderr(data: Buffer): void {
    const text = data.toString().trim();
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) this.config.log('[cfapi-stderr]', trimmed);
    }
  }

  private rejectAllPending(reason: string): void {
    this.isReady = false;
    if (this.pendingRequests.size === 0) return;
    const entries = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const pending of entries) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  private canWriteToSidecar(): boolean {
    const proc = this.sidecar;
    const stdin = proc?.stdin;
    if (!proc || proc.killed || proc.exitCode != null) return false;
    return Boolean(stdin && stdin.writable && !stdin.destroyed);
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
    this.stdoutBuffer += data.toString();
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (trimmed) this.processSidecarLine(trimmed);
    }
  }

  private processSidecarLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch (e) {
      this.config.log('Failed to parse sidecar message:', line, (e as Error).message);
      return;
    }
    this.routeSidecarMessage(msg);
  }

  private routeSidecarMessage(msg: Record<string, unknown>): void {
    if (msg.ready) {
      this.isReady = true;
      this.config.log(`CfApi sidecar ready: ${JSON.stringify(msg)}`);
      return;
    }
    if (msg.rpc === 'fetchPlaceholders') {
      this.handleFetchPlaceholdersRpc(msg);
      return;
    }
    if (msg.id !== undefined) {
      this.resolvePendingRequest(msg);
      return;
    }
    if (msg.progress) {
      this.config.onProgress?.(msg.progress as CfApiProgressEvent);
      return;
    }
    if (msg.status) {
      this.config.onStatus?.(msg.status as CfApiStatusEvent);
      return;
    }
    const event = parseSidecarEvent(msg);
    if (event) this.dispatchSidecarEvent(event);
  }

  private resolvePendingRequest(msg: Record<string, unknown>): void {
    const id = Number(msg.id);
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    this.pendingRequests.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (msg.ok) {
      pending.resolve(msg.result);
      return;
    }
    pending.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Sidecar error'));
  }

  private handleFetchPlaceholdersRpc(msg: Record<string, unknown>): void {
    const reqId = msg.reqId;
    try {
      const targetDir = normalizeIndexDir(msg.dir);
      const nodes = this.config.indexStore.list(targetDir);
      const entries = nodes
        .map(toFetchPlaceholderEntry)
        .filter((entry) => entry.name.length > 0 && matchesWildcardPattern(entry.name, msg.pattern));
      this.writeSidecarMessage({ rpcReply: reqId, ok: true, entries });
    } catch (err) {
      this.writeSidecarMessage({
        rpcReply: reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private writeSidecarMessage(payload: Record<string, unknown>): void {
    if (!this.canWriteToSidecar()) return;
    const line = `${JSON.stringify(payload)}\n`;
    try {
      this.sidecar!.stdin!.write(line, (err) => {
        if (!err) return;
        this.config.log(`CfApi sidecar write failed: ${err.message}`);
        this.rejectAllPending(`Sidecar write failed: ${err.message}`);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.config.log(`CfApi sidecar write threw: ${msg}`);
      this.rejectAllPending(`Sidecar write threw: ${msg}`);
    }
  }

  private dispatchSidecarEvent(event: CfApiSidecarEvent): void {
    this.config.onEvent?.(event);
    if (event.event === 'fileClosed') { this.config.onFileClosed?.(event); return; }
    if (event.event === 'dehydrateCompleted') { this.config.onDehydrateCompleted?.(event); return; }
    if (event.event === 'deleteCompleted') { this.config.onDeleteCompleted?.(event); return; }
    if (event.event === 'renameCompleted') { this.config.onRenameCompleted?.(event); return; }
    if (event.event === 'hydrationProgress') { this.config.onHydrationProgress?.(event); return; }
    this.config.onHydrationError?.(event);
  }

  /** Send command to sidecar and wait for response. Public so the runtime can forward in-sync state. */
  sendCommand(cmd: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.canWriteToSidecar()) {
        reject(new Error('Sidecar not connected'));
        return;
      }
      const id = ++this.requestId;
      const payload = JSON.stringify({ id, ...cmd }) + '\n';
      const timer = setTimeout(() => {
        if (!this.pendingRequests.has(id)) return;
        this.pendingRequests.delete(id);
        reject(new Error('Sidecar command timeout'));
      }, 30000);
      this.pendingRequests.set(id, { resolve, reject, timer });
      try {
        this.sidecar!.stdin!.write(payload, (err) => {
          if (!err) return;
          this.rejectAllPending(`Sidecar write failed: ${err.message}`);
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.rejectAllPending(`Sidecar write threw: ${msg}`);
      }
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
   * Build level-1 placeholders only; deep subdirectories are populated on demand
   * via the reverse `fetchPlaceholders` RPC when the shell expands a folder.
   */
  private buildPlaceholdersFromIndex(): PlaceholderInfo[] {
    const result: PlaceholderInfo[] = [];
    for (const node of this.config.indexStore.list('/')) {
      const placeholder = this.toTopLevelPlaceholder(node);
      if (placeholder) result.push(placeholder);
    }
    return result;
  }

  private toTopLevelPlaceholder(node: IndexNode): PlaceholderInfo | null {
    const relativePath = node.path.replace(/^[\\/]+/, '');
    if (!relativePath) return null;
    const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) ? node.mtime : 0;
    const creationTimeMs = typeof node.ctime === 'number' && Number.isFinite(node.ctime) ? node.ctime : mtimeMs;
    if (node.type === 'dir') {
      return {
        path: relativePath,
        isDir: true,
        size: 0,
        encSize: 0,
        fileId: node.path,
        partIndex: 0,
        chunkSize: 0,
        isPartial: false,
        blockIndex: 0,
        mtimeMs,
        creationTimeMs,
      };
    }
    if (!node.parts?.length) return null;
    const size = node.size || node.parts.reduce((sum, part) => sum + (part.size || 0), 0);
    const encSize = node.parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
    const policy = this.determineChunkSizes(size);
    return {
      path: relativePath,
      isDir: false,
      size,
      encSize,
      fileId: node.fileId ?? node.path,
      partIndex: 0,
      chunkSize: policy.bodyChunk || size,
      isPartial: size > policy.legacyThreshold,
      blockIndex: 0,
      mtimeMs,
      creationTimeMs,
    };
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
      isDir: Boolean(ph.isDir),
      fileId: ph.fileId,
      partIndex: ph.partIndex,
      blockIndex: ph.blockIndex,
      size: ph.size,
      encSize: ph.encSize,
      chunkSize: ph.chunkSize,
      mtimeMs: ph.mtimeMs ?? 0,
      creationTimeMs: ph.creationTimeMs ?? 0,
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