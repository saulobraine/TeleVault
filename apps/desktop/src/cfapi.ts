// TeleVault Cloud Files API (CfApi) integration for Windows SyncRoot and Placeholders.
// Communicates with televault-cfapi.exe sidecar via NamedPipe 'televault-cfapi'.

import fs = require('fs');
import path = require('path');
import { spawn, ChildProcess } from 'child_process';
import {
  buildPlaceholdersFromIndex,
  matchesWildcardPattern,
  normalizeIndexDir,
  parseSidecarEvent,
  resolvePackagedResourcePath,
  toCreatePlaceholderCommand,
  toConvertPlaceholderCommand,
  toFetchPlaceholderEntry,
} from './cfapi/protocol';
import type {
  CfApiConfig,
  CfApiProgressEvent,
  CfApiSidecarEvent,
  CfApiStatusEvent,
  FetchPlaceholderEntry,
  PlaceholderInfo,
} from './cfapi/protocol';
import { hydrateRangeFromDriveServer } from './cfapi/hydrate-range';
import { SHELL_EXT_CLSIDS } from './cfapi/shell-ext-registrar';
import {
  killChildProcessSync,
  registerChildProcess,
  unregisterChildProcess,
} from './main/child-process-registry';

export { matchesWildcardPattern };
export type {
  CfApiConfig,
  CfApiProgressEvent,
  CfApiSidecarEvent,
  CfApiStatusEvent,
  FetchPlaceholderEntry,
  PlaceholderInfo,
};

const SYNC_ROOT_ID = 'TeleVaultSyncRoot';
const SYNC_ROOT_DISPLAY = 'TeleVault';

/** Manages Cloud Files API synchronization root and placeholders. */
/** TTL do cache de listagem do fetchPlaceholders: casa com o watchdog do sidecar. */
export const FETCH_LISTING_CACHE_TTL_MS = 2000;
/** Backoff curto após erro em fetchPlaceholders para evitar empilhamento de listagens. */
export const FETCH_ERROR_BACKOFF_MS = 1000;
/** Backoff curto após timeout/erro em getDiskAllocationStats para evitar empilhamento de RPCs. */
export const DISK_STATS_ERROR_BACKOFF_MS = 5000;

export class CfApiManager {
  private _fetchPlaceholdersInflight = new Map<string, Promise<{ entries: unknown[]; error?: string }>>();
  private _fetchPlaceholdersCache = new Map<string, { at: number; entries: unknown[] }>();
  private _fetchPlaceholdersBackoff = new Map<string, { until: number; error: string }>();
  private _diskStatsInflight = new Map<string, Promise<unknown>>();
  private _diskStatsBackoff = new Map<string, { until: number; error: Error }>();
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
    this.warmPlaceholderCache();
    await this.registerSyncRoot();
    this.warmPlaceholderCache();
    this.config.log('CfApi manager started, SyncRoot registered');
  }

  /** Pre-warm root placeholder listing in memory before SyncRoot registration. */
  warmPlaceholderCache(): void {
    try {
      const nodes = this.config.indexStore.list('/');
      const entries = nodes
        .map(toFetchPlaceholderEntry)
        .filter((entry) => entry.name.length > 0) as unknown[];
      const now = Date.now();
      for (const key of ['|', '|*', '/|', '/|*']) {
        this._fetchPlaceholdersCache.set(key, { at: now, entries });
      }
    } catch {
      // Best-effort warmup; live RPCs will still query indexStore if needed.
    }
  }

  /** Read-only probe mode: initialize an in-process root path, never register/disconnect a SyncRoot. */
  async startReadOnly(): Promise<void> {
    if (process.platform !== 'win32') throw new Error('Read-only CFAPI probes are only supported on Windows.');
    await this.launchSidecar(true);
    await this.waitForReady(5000);
    const response = await this.sendCommand({ action: 'setReadOnlyRoot', path: this.config.syncRootPath }) as { readOnly?: boolean };
    if (response?.readOnly !== true) throw new Error('readonly-sidecar-capability-unavailable');
    const registration = await this.sendCommand({ action: 'querySyncRootRegistration', path: this.config.syncRootPath }) as { registered?: boolean };
    if (registration?.registered === true) throw new Error('readonly-syncroot-registered');
    if (registration?.registered !== false) throw new Error('readonly-syncroot-registration-unknown');
  }

  /** Closes a read-only sidecar without issuing a CFAPI disconnect or unregister command. */
  async shutdownReadOnly(): Promise<void> {
    const proc = this.sidecar;
    if (proc) {
      await new Promise<void>((resolve) => {
        let finished = false;
        const done = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { proc.kill(); } catch {}
          done();
        }, 1500);
        proc.once('exit', done);
        try { proc.stdin?.end(); } catch { done(); }
      });
      unregisterChildProcess(proc);
      this.sidecar = null;
    }
    this.isReady = false;
  }

  /** Force-kill the sidecar process tree without waiting for graceful IPC shutdown. */
  forceKillSidecar(): void {
    const proc = this.sidecar;
    this.sidecar = null;
    this.isReady = false;
    if (!proc) return;
    unregisterChildProcess(proc);
    killChildProcessSync(proc);
  }

  /** Launch televault-cfapi.exe sidecar process. */
  private async launchSidecar(readOnly = false): Promise<void> {
    const exePath = this.resolveSidecarPath(readOnly);
    if (!fs.existsSync(exePath)) {
      throw new Error(`Sidecar not found: ${exePath}`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, TELEVAULT_PARENT_PID: String(process.pid) };
    if (readOnly) env.TELEVAULT_CFAPI_READ_ONLY = '1';
    else delete env.TELEVAULT_CFAPI_READ_ONLY;
    const proc = spawn(exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
      windowsHide: true,
      env,
    });
    this.attachSidecarListeners(proc);
  }

  /** Attach stdout, stderr, stdin error, and lifecycle listeners to a sidecar process. */
  attachSidecarListeners(proc: ChildProcess): void {
    this.sidecar = proc;
    registerChildProcess(proc);
    proc.stdout?.on('data', (data: Buffer) => this.handleSidecarMessage(data));
    proc.stderr?.on('data', (data: Buffer) => this.handleSidecarStderr(data));
    proc.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? 'UNKNOWN';
      this.config.log(`CfApi sidecar stdin error (${code}): ${err.message}`);
      this.rejectAllPending(`Sidecar stdin error (${code}): ${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      unregisterChildProcess(proc);
      this.config.log(`CfApi sidecar exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
      this.rejectAllPending(`Sidecar exited with code ${code ?? 'null'}`);
    });
    proc.on('close', (code) => {
      unregisterChildProcess(proc);
      this.rejectAllPending(`Sidecar closed with code ${code ?? 'null'}`);
    });
    proc.on('error', (err) => {
      unregisterChildProcess(proc);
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

  cancelPendingCommands(reason = 'Sidecar commands cancelled during shutdown'): void {
    this.rejectAllPending(reason);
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

  private resolveSidecarPath(readOnly = false): string {
    if (readOnly) {
      const override = this.config.readOnlySidecarPath;
      if (!override || !path.isAbsolute(override) || !fs.existsSync(override) || !fs.statSync(override).isFile()) {
        throw new Error('Read-only mode requires a separately built sidecar path; packaged vendor sidecar is never used.');
      }
      return path.resolve(override);
    }
    const rel = path.join('vendor', 'televault-cfapi', 'bin', 'televault-cfapi.exe');
    const found = resolvePackagedResourcePath(rel, __dirname);
    if (found) return found;
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    return resourcesPath ? path.join(resourcesPath, rel) : path.join(__dirname, '..', rel);
  }

  private resolveIconResource(): string {
    const found = resolvePackagedResourcePath(path.join('assets', 'icon.ico'), __dirname);
    return found ? `${found},0` : '%SystemRoot%\\System32\\shell32.dll,0';
  }

  /** Handle JSON messages from sidecar. */
  private handleSidecarMessage(data: Buffer): void {
    this.stdoutBuffer += data.toString();
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';
    // Prioridade da rajada: replies fetchPlaceholders primeiro (watchdog
    // de 2s do Explorer), demais linhas depois — sem isto, uma fila de
    // comandos da varredura atrasava o reply até o timeout (final4/6).
    const rpcLines: string[] = [];
    const otherLines: string[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      (trimmed.includes('"fetchPlaceholders"') ? rpcLines : otherLines).push(trimmed);
    }
    for (const line of rpcLines) this.processSidecarLine(line);
    for (const line of otherLines) this.processSidecarLine(line);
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
    void this._handleFetchPlaceholdersRpcDebounced(msg).catch(() => { /* reply já nomeada no caminho de erro */ });
  }

  /**
   * Rajada pós-mount do Explorer: N callbacks idênticos (dir|pattern) em
   * ~2s viram 1 listagem — os demais reusam a MESMA promise (até o watchdog
   * de 2s do sidecar expirar). Sem isto, o host re-listava a cada callback
   * sob contenção (46 timeouts seguidos no final5, log vivo, dreno adiado).
   */
  private async _handleFetchPlaceholdersRpcDebounced(msg: Record<string, unknown>): Promise<void> {
    const reqId = msg.reqId;
    const startedAt = Date.now();
    const reply = (payload: Record<string, unknown>, source: string): void => {
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= 250) {
        const count = Array.isArray(payload.entries) ? payload.entries.length : 0;
        this.config.log('[cfapi] fetchPlaceholders lento elapsedMs=' + elapsedMs + ' source=' + source + ' entries=' + count);
      }
      this.writeSidecarMessage(payload);
    };
    // Windows paths and wildcard matching are case-insensitive. Canonicalize
    // before cache/coalescing so Explorer spelling variants share one listing.
    const normalizedDir = normalizeIndexDir(msg.dir).toLocaleLowerCase('en-US');
    const normalizedPattern = typeof msg.pattern === 'string' ? msg.pattern.trim().toLocaleLowerCase('en-US') : '';
    const key = normalizedDir + '|' + normalizedPattern;
    // Cache TTL curto (watchdog do Explorer): rajada de dirs distintos
    // dentro de 2s reutiliza a listagem em vez de re-listar sob contenção.
    const now = Date.now();
    const cached = this._fetchPlaceholdersCache.get(key);
    if (cached && now - cached.at < FETCH_LISTING_CACHE_TTL_MS) {
      reply({ rpcReply: reqId, ok: true, entries: cached.entries }, 'cache');
      return;
    }
    const backoff = this._fetchPlaceholdersBackoff.get(key);
    if (backoff && now < backoff.until) {
      reply({ rpcReply: reqId, ok: false, error: backoff.error }, 'backoff');
      return;
    }
    let inflight = this._fetchPlaceholdersInflight.get(key);
    if (!inflight) {
      inflight = (async () => {
        const targetDir = normalizeIndexDir(msg.dir);
        const nodes = this.config.indexStore.list(targetDir);
        const entries: unknown[] = [];
        const chunkSize = 2000;
        for (let i = 0; i < nodes.length; i += chunkSize) {
          const end = Math.min(i + chunkSize, nodes.length);
          for (let j = i; j < end; j++) {
            const entry = toFetchPlaceholderEntry(nodes[j]);
            if (entry.name.length > 0 && matchesWildcardPattern(entry.name, msg.pattern)) {
              entries.push(entry);
            }
          }
          if (end < nodes.length) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        return { entries };
      })().catch((err: unknown) => ({
        entries: [] as unknown[],
        error: err instanceof Error ? err.message : String(err),
      }));
      this._fetchPlaceholdersInflight.set(key, inflight);
      void inflight.then(({ entries, error }) => {
        if (this._fetchPlaceholdersInflight.get(key) === inflight) {
          this._fetchPlaceholdersInflight.delete(key);
        }
        if (error) {
          if (this._fetchPlaceholdersBackoff.size >= 512) {
            const oldestKey = this._fetchPlaceholdersBackoff.keys().next().value;
            if (oldestKey !== undefined) this._fetchPlaceholdersBackoff.delete(oldestKey);
          }
          this._fetchPlaceholdersBackoff.set(key, { until: Date.now() + FETCH_ERROR_BACKOFF_MS, error });
          return;
        }
        this._fetchPlaceholdersBackoff.delete(key);
        this._fetchPlaceholdersCache.set(key, { at: Date.now(), entries });
      });
    }
    const { entries, error } = await inflight;
    reply(error
      ? { rpcReply: reqId, ok: false, error }
      : { rpcReply: reqId, ok: true, entries }, 'index');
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
    if (cmd.action === 'getDiskAllocationStats') {
      return this._sendDiskAllocationStatsSingleFlight(cmd);
    }
    return this._sendCommandRaw(cmd);
  }

  private _sendDiskAllocationStatsSingleFlight(cmd: Record<string, unknown>): Promise<unknown> {
    const rawPath = typeof cmd.path === 'string' ? cmd.path : this.config.syncRootPath;
    const key = rawPath.replace(/\\/g, '/').toLocaleLowerCase('en-US');
    const backoff = this._diskStatsBackoff.get(key);
    if (backoff && Date.now() < backoff.until) {
      return Promise.reject(backoff.error);
    }
    const existing = this._diskStatsInflight.get(key);
    if (existing) return existing;

    const promise = this._sendCommandRaw(cmd).then(
      (result) => {
        this._diskStatsBackoff.delete(key);
        return result;
      },
      (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        const now = Date.now();
        for (const [entryKey, entry] of this._diskStatsBackoff) {
          if (now >= entry.until) this._diskStatsBackoff.delete(entryKey);
        }
        if (this._diskStatsBackoff.size >= 512) {
          const oldestKey = this._diskStatsBackoff.keys().next().value;
          if (oldestKey !== undefined) this._diskStatsBackoff.delete(oldestKey);
        }
        this._diskStatsBackoff.set(key, {
          until: now + DISK_STATS_ERROR_BACKOFF_MS,
          error,
        });
        throw error;
      },
    ).finally(() => {
      if (this._diskStatsInflight.get(key) === promise) {
        this._diskStatsInflight.delete(key);
      }
    });
    this._diskStatsInflight.set(key, promise);
    return promise;
  }

  private _sendCommandRaw(cmd: Record<string, unknown>): Promise<unknown> {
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
      thumbnailProviderClsid: SHELL_EXT_CLSIDS.thumbnailProvider,
      customStateHandlerClsid: SHELL_EXT_CLSIDS.customStateProvider,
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
    const placeholders = buildPlaceholdersFromIndex(this.config.indexStore);
    const rootPath = this.config.syncRootPath;
    const existsAsync = async (relPath: string): Promise<boolean> => {
      try {
        await fs.promises.access(path.join(rootPath, relPath));
        return true;
      } catch {
        return false;
      }
    };
    let created = 0;
    let converted = 0;
    let already = 0;
    const failures: string[] = [];
    for (let i = 0; i < placeholders.length; i++) {
      if (i > 0 && i % 25 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (this._fetchPlaceholdersInflight.size > 0) {
        await Promise.allSettled([...this._fetchPlaceholdersInflight.values()]);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const ph = placeholders[i];
      // A directory always needs its placeholder chain; a file may already exist
      // on disk as a plain file, in which case it is CONVERTED (bytes kept) so
      // Windows can track and icon its state.
      if (!ph.isDir) {
        const onDisk = await existsAsync(ph.path);
        if (onDisk) {
          try {
            await this.sendCommand(toConvertPlaceholderCommand(ph));
            converted++;
            continue;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // 0x80070178 means it is already a cloud file: not a failure.
            if (/80070178|not a cloud file|não é um arquivo em nuvem/i.test(msg)) {
              already++;
              continue;
            }
            if (failures.length < 5) failures.push(`${ph.path}: ${msg}`);
            continue;
          }
        }
      }
      try {
        await this.createPlaceholder(ph);
        created++;
      } catch (err) {
        // Keep the first few messages; a thousand identical lines help nobody.
        if (failures.length < 5) failures.push(`${ph.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const failed = placeholders.length - created - converted - already;
    this.config.log(
      `Placeholders: ${created} criado(s), ${converted} convertido(s) de arquivo solto, ${already} já em nuvem`
      + `${failed ? `, ${failed} falharam` : ''} (total ${placeholders.length}).`,
    );
    if (failures.length) this.config.log(`Falhas: ${failures.join(' | ')}`);
  }

  private async createPlaceholder(ph: PlaceholderInfo): Promise<void> {
    await this.sendCommand(toCreatePlaceholderCommand(ph));
  }

  /**
   * Fetch a plaintext byte range through DriveServer. The server owns Telegram
   * part stitching and decryption; the sidecar uses the same loopback Range API.
   */
  async hydrateRange(fileId: string, _partIndex: number, _blockIndex: number, offset: number, length: number): Promise<Buffer> {
    return hydrateRangeFromDriveServer(this.config.indexStore, this.config.driveServer, fileId, offset, length);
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
      unregisterChildProcess(this.sidecar);
      this.sidecar = null;
    }
    this.isReady = false;
  }
}
