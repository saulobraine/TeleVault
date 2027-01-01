'use strict';

import fs = require('node:fs');
import path = require('node:path');
import {
  buildExclusionsList,
  createExcludePolicy,
  isLockedFileError,
  isSameOrSubpath,
  resolveSafeRelativePath,
} from './exclude-policy';
import type { ExcludePolicy } from './exclude-policy';
import { clampTransfers } from '../tuning';
import { isValidComputersRemotePrefix } from './folder-store';
import type { LocalRootStore } from './folder-store';
import type {
  AddLocalRootInput,
  LocalRootConfig,
  LocalRootMode,
  LocalRootPreview,
  LocalRootRuntimeState,
  LocalRootStatus,
  LocalSyncFsAdapter,
  LocalSyncJournalEntry,
  LocalSyncJournalSnapshot,
  LocalSyncRemoteClient,
  LocalSyncRemoteFile,
  LocalSyncRetryEntry,
  PreviewLocalRootInput,
  RemoveLocalRootInput,
  RemoveLocalRootResult,
  SetLocalRootPausedInput,
  UpdateLocalRootModeInput,
} from './types';

export interface LocalRootWatcherHandle {
  close(): void;
}

export type LocalRootWatchFactory = (
  rootPath: string,
  onChange: (filename: string | null) => void,
  onError: (error: unknown) => void,
) => LocalRootWatcherHandle;

export interface RetryEntry extends LocalSyncRetryEntry {}

interface RootRuntime {
  state: LocalRootRuntimeState;
  lastSyncAt?: number;
  error?: string;
  watcher: LocalRootWatcherHandle | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  syncAbortController: AbortController | null;
  retries: Map<string, RetryEntry>;
}

interface UploadSlotWaiter {
  signal: AbortSignal;
  resolve: (release: (() => void) | null) => void;
  onAbort: () => void;
}

export interface LocalFolderSyncManagerDeps {
  store: LocalRootStore;
  remote: LocalSyncRemoteClient;
  dataDir: string;
  getProtectedRoots: () => string[];
  isGloballyPaused?: () => boolean;
  fsAdapter?: LocalSyncFsAdapter;
  watchFactory?: LocalRootWatchFactory;
  log?: (...args: unknown[]) => void;
  onStateChange?: () => void;
  now?: () => number;
  debounceMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxRetryAttempts?: number;
  circuitBreakerMinBaseline?: number;
  circuitBreakerDeleteRatio?: number;
  /** Global upload ceiling shared by every configured local root. */
  getMaxConcurrent?: () => number;
}

interface ScannedLocalFile {
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
}

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_RETRY_BASE_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 60_000;
const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const DEFAULT_BREAKER_MIN_BASELINE = 5;
const DEFAULT_BREAKER_DELETE_RATIO = 0.5;
const DISCONNECT_ERROR_CODES = new Set(['ENOENT', 'ENODEV', 'EIO', 'ENXIO', 'UNKNOWN']);

function createNodeFsAdapter(): LocalSyncFsAdapter {
  return {
    async exists(targetPath: string): Promise<boolean> {
      try {
        await fs.promises.access(targetPath);
        return true;
      } catch {
        return false;
      }
    },
    async lstat(targetPath: string) {
      const stats = await fs.promises.lstat(targetPath);
      return {
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        isSymbolicLink: stats.isSymbolicLink(),
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        dev: stats.dev,
        ino: stats.ino,
      };
    },
    realpath: (targetPath: string) => fs.promises.realpath(targetPath),
    async readdir(targetPath: string) {
      const items = await fs.promises.readdir(targetPath, { withFileTypes: true });
      return items.map((item) => ({
        name: item.name,
        isDirectory: item.isDirectory(),
        isFile: item.isFile(),
        isSymbolicLink: item.isSymbolicLink(),
      }));
    },
    async mkdir(targetPath: string): Promise<void> {
      await fs.promises.mkdir(targetPath, { recursive: true });
    },
    readFile: (targetPath: string) => fs.promises.readFile(targetPath),
    writeFile: (targetPath: string, data: Buffer) => fs.promises.writeFile(targetPath, data),
    removeFile: (targetPath: string) => fs.promises.rm(targetPath, { force: true }),
  };
}

function defaultWatchFactory(
  rootPath: string,
  onChange: (filename: string | null) => void,
  onError: (error: unknown) => void,
): LocalRootWatcherHandle {
  const watcher = fs.watch(rootPath, { recursive: true, persistent: false }, (_event, filename) => {
    onChange(filename ? String(filename) : null);
  });
  watcher.on('error', (error) => onError(error));
  return { close: () => watcher.close() };
}

function isDisconnectedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = String((error as { code?: unknown }).code ?? '').toUpperCase();
  return DISCONNECT_ERROR_CODES.has(code);
}

function pathKey(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').toLowerCase();
}

function joinRemotePath(prefix: string, relativePath: string): string {
  const cleanPrefix = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `${cleanPrefix}/${cleanRel}`;
}

function validateDownloadRelativePath(relativePath: string): string[] {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new Error('Caminho relativo remoto inválido.');
  }
  if (/[\x00-\x1f]/.test(relativePath) || relativePath.includes(':') || relativePath.includes('\\')) {
    throw new Error(`Caminho remoto inseguro recusado: ${relativePath}`);
  }
  if (relativePath.startsWith('/') || relativePath.includes('//')) {
    throw new Error(`Caminho remoto absoluto ou vazio recusado: ${relativePath}`);
  }
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Segmento remoto inválido recusado: ${relativePath}`);
    }
  }
  return segments;
}

function resolveSafeLocalDownloadPath(rootPath: string, relativePath: string): string {
  const segments = validateDownloadRelativePath(relativePath);
  const resolved = path.win32.resolve(rootPath, ...segments);
  if (!isSameOrSubpath(rootPath, resolved)) {
    throw new Error(`Caminho de download fora da raiz configurada: ${relativePath}`);
  }
  return resolved;
}

function createEmptyRuntime(paused: boolean): RootRuntime {
  return {
    state: paused ? 'paused' : 'idle',
    watcher: null,
    debounceTimer: null,
    retryTimer: null,
    inFlight: null,
    syncAbortController: null,
    retries: new Map(),
  };
}

function computeBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
  const raw = baseMs * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(maxMs, raw);
}

function isRetryableRemoteError(error: unknown): boolean {
  const record = error as { statusCode?: unknown; status?: unknown; code?: unknown; retryable?: unknown } | null;
  const status = Number(record?.statusCode ?? record?.status ?? 0);
  const code = String(record?.code ?? '').toUpperCase();
  return record?.retryable === true
    || ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
    || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isPermanentRemoteFileError(error: unknown): boolean {
  const record = error as { statusCode?: unknown; status?: unknown } | null;
  const status = Number(record?.statusCode ?? record?.status ?? 0);
  return status === 400 || status === 404 || status === 413 || status === 415 || status === 422;
}

function shouldTripDeleteCircuitBreaker(
  baselineCount: number,
  pendingDeleteCount: number,
  minBaseline: number,
  ratio: number,
): boolean {
  if (pendingDeleteCount === 0 || baselineCount === 0) return false;
  if (pendingDeleteCount >= baselineCount) return true;
  if (baselineCount < minBaseline) return false;
  return pendingDeleteCount / baselineCount > ratio;
}

function inodeKey(dev: number | undefined, ino: number | undefined): string | null {
  if (typeof dev !== 'number' || typeof ino !== 'number' || ino === 0) return null;
  return `${dev}:${ino}`;
}

export class LocalFolderSyncManager {
  private readonly _deps: LocalFolderSyncManagerDeps;
  private readonly _fs: LocalSyncFsAdapter;
  private readonly _watchFactory: LocalRootWatchFactory;
  private readonly _now: () => number;
  private readonly _runtimes = new Map<string, RootRuntime>();
  private readonly _journals = new Map<string, Map<string, LocalSyncJournalEntry>>();
  private readonly _uploadSlotWaiters: UploadSlotWaiter[] = [];
  private readonly _uploadBatches = new Set<() => void>();
  private readonly _removingRoots = new Set<string>();
  private _activeUploads = 0;
  private _started = false;

  constructor(deps: LocalFolderSyncManagerDeps) {
    this._deps = deps;
    this._fs = deps.fsAdapter ?? createNodeFsAdapter();
    this._watchFactory = deps.watchFactory ?? defaultWatchFactory;
    this._now = deps.now ?? Date.now;
  }

  private _runtimeFor(root: LocalRootConfig): RootRuntime {
    const existing = this._runtimes.get(root.id);
    if (existing) return existing;
    const created = createEmptyRuntime(root.paused);
    this._runtimes.set(root.id, created);
    return created;
  }

  private _journalFilePath(rootId: string): string {
    return path.join(this._deps.dataDir, 'local-sync', `${rootId}.journal.json`);
  }

  private async _loadJournal(rootId: string): Promise<Map<string, LocalSyncJournalEntry>> {
    const cached = this._journals.get(rootId);
    if (cached) return cached;
    const map = new Map<string, LocalSyncJournalEntry>();
    const file = this._journalFilePath(rootId);
    try {
      const raw = await this._fs.readFile(file);
      const parsed = JSON.parse(raw.toString('utf8')) as Partial<LocalSyncJournalSnapshot>;
      const entries = parsed.entries ?? {};
      for (const entry of Object.values(entries)) {
        if (!entry || typeof entry.relativePath !== 'string') continue;
        map.set(pathKey(entry.relativePath), entry);
      }
      const runtime = this._runtimes.get(rootId);
      for (const [key, retry] of Object.entries(parsed.retries ?? {})) {
        if (!retry || typeof retry.relativePath !== 'string' || !Number.isSafeInteger(retry.attempts) || retry.attempts < 1 || !Number.isFinite(retry.nextAttemptAt)) continue;
        runtime?.retries.set(key, {
          relativePath: retry.relativePath,
          attempts: retry.attempts,
          nextAttemptAt: retry.nextAttemptAt,
          ...(retry.kind === 'permanent' ? { kind: 'permanent' as const } : { kind: 'transient' as const }),
          ...(typeof retry.reason === 'string' ? { reason: retry.reason.slice(0, 500) } : {}),
          ...(Number.isFinite(retry.size) ? { size: retry.size } : {}),
          ...(Number.isFinite(retry.mtimeMs) ? { mtimeMs: retry.mtimeMs } : {}),
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw Object.assign(new Error(`Journal de sincronização local inválido ou inacessível; sincronização bloqueada para preservar o estado: ${rootId}.`, { cause: error }), { code: 'ELOCALSYNCJOURNAL' });
      }
    }
    this._journals.set(rootId, map);
    return map;
  }

  private async _saveJournal(rootId: string): Promise<void> {
    const map = this._journals.get(rootId);
    if (!map) return;
    const file = this._journalFilePath(rootId);
    const runtime = this._runtimes.get(rootId);
    const snapshot: LocalSyncJournalSnapshot = {
      entries: Object.fromEntries(map.entries()),
      retries: runtime ? Object.fromEntries(runtime.retries.entries()) : {},
    };
    await this._fs.mkdir(path.dirname(file));
    await this._fs.writeFile(file, Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8'));
  }

  private _policyFor(root: LocalRootConfig): ExcludePolicy {
    return createExcludePolicy({
      isDrive: root.isDrive,
      isSystemDrive: root.isSystemDrive,
      protectedRoots: this._deps.getProtectedRoots(),
      ignoreDevArtifacts: Boolean(root.ignoreDevArtifacts),
      customExclusions: root.customExclusions,
    });
  }

  private _emitChange(): void {
    this._deps.onStateChange?.();
  }

  private _log(...args: unknown[]): void {
    this._deps.log?.(...args);
  }

  previewRoot(input: PreviewLocalRootInput): LocalRootPreview {
    return this._deps.store.preview(input);
  }

  listRoots(): LocalRootStatus[] {
    return this._deps.store.list().map((root) => this._buildStatus(root));
  }

  private _buildStatus(root: LocalRootConfig): LocalRootStatus {
    const runtime = this._runtimeFor(root);
    const exclusions = buildExclusionsList({
      isDrive: root.isDrive,
      isSystemDrive: root.isSystemDrive,
      protectedRoots: this._deps.getProtectedRoots(),
      ignoreDevArtifacts: Boolean(root.ignoreDevArtifacts),
      customExclusions: root.customExclusions,
    });
    return {
      id: root.id,
      localPath: root.localPath,
      displayName: root.displayName,
      remotePath: root.remotePath,
      mode: root.mode,
      isDrive: root.isDrive,
      isSystemDrive: root.isSystemDrive,
      paused: root.paused,
      ignoreDevArtifacts: Boolean(root.ignoreDevArtifacts),
      state: root.paused ? 'paused' : runtime.state,
      exclusions,
      ...(runtime.lastSyncAt !== undefined ? { lastSyncAt: runtime.lastSyncAt } : {}),
      pendingCount: runtime.retries.size,
      ...(runtime.error ? { error: runtime.error } : {}),
    };
  }

  start(): void {
    if (this._started) return;
    this._started = true;
    for (const root of this._deps.store.list()) {
      if (root.paused) continue;
      this._attachWatcher(root);
      void this.syncRoot(root.id);
    }
  }

  async stop(): Promise<void> {
    this._started = false;
    const pending: Promise<void>[] = [];
    for (const runtime of this._runtimes.values()) {
      this._teardownRuntimeTimers(runtime);
      runtime.syncAbortController?.abort();
      if (runtime.inFlight) pending.push(runtime.inFlight);
    }
    await Promise.allSettled(pending);
  }

  private _teardownRuntimeTimers(runtime: RootRuntime): void {
    runtime.watcher?.close();
    runtime.watcher = null;
    if (runtime.debounceTimer) clearTimeout(runtime.debounceTimer);
    runtime.debounceTimer = null;
    if (runtime.retryTimer) clearTimeout(runtime.retryTimer);
    runtime.retryTimer = null;
  }

  addRoot(input: AddLocalRootInput): LocalRootStatus {
    const created = this._deps.store.add(input);
    const runtime = this._runtimeFor(created);
    runtime.state = 'idle';
    runtime.error = undefined;
    if (this._started && !created.paused) {
      this._attachWatcher(created);
      void this.syncRoot(created.id);
    }
    this._emitChange();
    return this._buildStatus(created);
  }

  updateMode(input: UpdateLocalRootModeInput): LocalRootStatus {
    const updated = this._deps.store.updateMode(input.id, input.mode as LocalRootMode);
    this._emitChange();
    return this._buildStatus(updated);
  }

  setPaused(input: SetLocalRootPausedInput): LocalRootStatus {
    const updated = this._deps.store.setPaused(input.id, input.paused);
    const runtime = this._runtimeFor(updated);
    if (updated.paused) {
      this._teardownRuntimeTimers(runtime);
      runtime.syncAbortController?.abort();
      runtime.state = 'paused';
      this._emitChange();
      return this._buildStatus(updated);
    }
    runtime.state = 'idle';
    runtime.error = undefined;
    if (this._started) {
      this._attachWatcher(updated);
      void this.syncRoot(updated.id);
    }
    this._emitChange();
    return this._buildStatus(updated);
  }

  async removeRoot(input: RemoveLocalRootInput): Promise<RemoveLocalRootResult> {
    const target = this._deps.store.get(input.id);
    if (!target) throw new Error('Pasta local não encontrada.');
    const runtime = this._runtimes.get(target.id);
    this._removingRoots.add(target.id);
    try {
      runtime?.syncAbortController?.abort();
      if (runtime?.inFlight) await runtime.inFlight.catch(() => undefined);
      const deletedRemote = input.deleteRemote
        ? await this._deleteRemotePrefixSafe(target.remotePath)
        : false;
      this._deps.store.remove(target.id);
      if (runtime) this._teardownRuntimeTimers(runtime);
      this._runtimes.delete(target.id);
      this._journals.delete(target.id);
      await this._fs.removeFile(this._journalFilePath(target.id)).catch(() => undefined);
      this._emitChange();
      return { removed: true, deletedRemote };
    } finally {
      this._removingRoots.delete(target.id);
      const currentRoot = this._deps.store.get(target.id);
      if (this._started && currentRoot && !currentRoot.paused) void this.syncRoot(target.id);
    }
  }

  private async _deleteRemotePrefixSafe(remotePath: string): Promise<boolean> {
    if (!isValidComputersRemotePrefix(remotePath)) {
      throw new Error(`Prefixo remoto recusado fora de /Computadores/: ${remotePath}`);
    }
    return this._deps.remote.deletePrefix(remotePath);
  }

  private _attachWatcher(root: LocalRootConfig): void {
    const runtime = this._runtimeFor(root);
    if (runtime.watcher) return;
    try {
      runtime.watcher = this._watchFactory(
        root.localPath,
        () => this._scheduleDebouncedSync(root.id),
        () => this._markDisconnected(runtime),
      );
    } catch (error) {
      if (isDisconnectedError(error)) {
        this._markDisconnected(runtime);
        return;
      }
      runtime.state = 'error';
      runtime.error = error instanceof Error ? error.message : String(error);
    }
  }

  private _scheduleDebouncedSync(rootId: string): void {
    const root = this._deps.store.get(rootId);
    if (!root || root.paused) return;
    const runtime = this._runtimeFor(root);
    if (runtime.debounceTimer) clearTimeout(runtime.debounceTimer);
    const delayMs = this._deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    runtime.debounceTimer = setTimeout(() => {
      runtime.debounceTimer = null;
      void this.syncRoot(rootId);
    }, delayMs);
    runtime.debounceTimer.unref?.();
  }

  syncRoot(rootId: string): Promise<void> {
    const root = this._deps.store.get(rootId);
    if (!root) return Promise.resolve();
    const runtime = this._runtimeFor(root);
    if (runtime.inFlight) return runtime.inFlight;
    if (root.paused || this._deps.isGloballyPaused?.()) return Promise.resolve();
    const controller = new AbortController();
    runtime.syncAbortController = controller;
    const task = this._runSyncCycle(root, runtime, controller.signal).finally(() => {
      runtime.inFlight = null;
      if (runtime.syncAbortController === controller) runtime.syncAbortController = null;
      const currentRoot = this._deps.store.get(rootId);
      if (controller.signal.aborted && this._started && currentRoot && !currentRoot.paused && !this._removingRoots.has(rootId)) {
        void this.syncRoot(rootId);
        return;
      }
      if (!controller.signal.aborted) this._armNextRetryTimer(root.id, runtime);
    });
    runtime.inFlight = task;
    return task;
  }

  private async _runSyncCycle(root: LocalRootConfig, runtime: RootRuntime, signal: AbortSignal): Promise<void> {
    const policy = this._policyFor(root);
    runtime.state = 'scanning';
    runtime.error = undefined;
    this._emitChange();

    const canonicalRoot = await this._resolveReachableRoot(root.localPath);
    if (!canonicalRoot) {
      this._markDisconnected(runtime);
      return;
    }

    try {
      const journal = await this._loadJournal(root.id);
      const localFiles = await this._scanTree(root.localPath, canonicalRoot, policy);
      const remoteFiles = await this._deps.remote.listFiles(root.remotePath);
      runtime.state = 'syncing';
      this._emitChange();
      await this._applySyncDiff(root, runtime, journal, localFiles, remoteFiles, policy, signal);
      await this._saveJournal(root.id);
      runtime.lastSyncAt = this._now();
      runtime.state = 'idle';
      this._emitChange();
    } catch (error) {
      if (isDisconnectedError(error)) {
        this._markDisconnected(runtime);
        return;
      }
      runtime.state = 'error';
      runtime.error = error instanceof Error ? error.message : String(error);
      this._log('[local-sync] falha na raiz:', root.localPath, runtime.error);
      this._emitChange();
    }
  }

  private _markDisconnected(runtime: RootRuntime): void {
    this._teardownRuntimeTimers(runtime);
    runtime.state = 'disconnected';
    runtime.error = 'Unidade ou pasta desconectada. Nenhum arquivo remoto foi alterado.';
    this._emitChange();
  }

  private async _resolveReachableRoot(localPath: string): Promise<string | null> {
    try {
      if (!(await this._fs.exists(localPath))) return null;
      const stats = await this._fs.lstat(localPath);
      if (!stats.isDirectory || stats.isSymbolicLink) return null;
      return this._fs.realpath ? await this._fs.realpath(localPath) : localPath;
    } catch {
      return null;
    }
  }

  private async _isSafeCanonicalPath(targetPath: string, canonicalRoot: string): Promise<boolean> {
    if (!this._fs.realpath) return true;
    try {
      const resolved = await this._fs.realpath(targetPath);
      return isSameOrSubpath(canonicalRoot, resolved);
    } catch {
      return false;
    }
  }

  private async _scanTree(
    rootPath: string,
    canonicalRoot: string,
    policy: ExcludePolicy,
  ): Promise<Map<string, ScannedLocalFile>> {
    const collected = new Map<string, ScannedLocalFile>();
    const visitedInodes = new Set<string>();
    await this._walkDir(rootPath, canonicalRoot, rootPath, policy, collected, visitedInodes);
    return collected;
  }

  private async _walkDir(
    rootPath: string,
    canonicalRoot: string,
    currentDir: string,
    policy: ExcludePolicy,
    collected: Map<string, ScannedLocalFile>,
    visitedInodes: Set<string>,
  ): Promise<void> {
    if (!(await this._isSafeCanonicalPath(currentDir, canonicalRoot))) return;
    if (!(await this._markInodeVisited(currentDir, visitedInodes))) return;
    let entries;
    try {
      entries = await this._fs.readdir(currentDir);
    } catch (error) {
      if (isLockedFileError(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = resolveSafeRelativePath(rootPath, absolutePath);
      if (entry.isSymbolicLink || policy.isExcluded(absolutePath, relativePath)) continue;
      if (entry.isDirectory) {
        await this._walkDir(rootPath, canonicalRoot, absolutePath, policy, collected, visitedInodes);
        continue;
      }
      if (!entry.isFile) continue;
      await this._collectFile(absolutePath, relativePath, canonicalRoot, collected);
    }
  }

  private async _markInodeVisited(targetDir: string, visitedInodes: Set<string>): Promise<boolean> {
    try {
      const stats = await this._fs.lstat(targetDir);
      if (stats.isSymbolicLink || !stats.isDirectory) return false;
      const key = inodeKey(stats.dev, stats.ino);
      if (!key) return true;
      if (visitedInodes.has(key)) return false;
      visitedInodes.add(key);
      return true;
    } catch (error) {
      if (isLockedFileError(error)) return false;
      throw error;
    }
  }

  private async _collectFile(
    absolutePath: string,
    relativePath: string,
    canonicalRoot: string,
    collected: Map<string, ScannedLocalFile>,
  ): Promise<void> {
    try {
      const stats = await this._fs.lstat(absolutePath);
      if (stats.isSymbolicLink || !stats.isFile) return;
      if (!(await this._isSafeCanonicalPath(absolutePath, canonicalRoot))) return;
      collected.set(pathKey(relativePath), {
        relativePath,
        absolutePath,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
      });
    } catch (error) {
      if (isLockedFileError(error)) return;
      throw error;
    }
  }

  private async _applySyncDiff(
    root: LocalRootConfig,
    runtime: RootRuntime,
    journal: Map<string, LocalSyncJournalEntry>,
    localFiles: Map<string, ScannedLocalFile>,
    remoteFiles: readonly LocalSyncRemoteFile[],
    policy: ExcludePolicy,
    signal: AbortSignal,
  ): Promise<void> {
    const remoteByKey = new Map(remoteFiles.map((file) => [pathKey(file.relativePath), file]));
    await this._uploadLocalChanges(root, runtime, journal, localFiles, remoteByKey, signal);
    if (signal.aborted || root.mode !== 'mirror') return;
    await this._propagateMirrorDeletes(root, journal, localFiles, remoteByKey);
    await this._downloadMirrorChanges(root, runtime, journal, localFiles, remoteByKey.values(), policy);
  }

  private async _uploadLocalChanges(
    root: LocalRootConfig,
    runtime: RootRuntime,
    journal: Map<string, LocalSyncJournalEntry>,
    localFiles: Map<string, ScannedLocalFile>,
    remoteByKey: Map<string, LocalSyncRemoteFile>,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this._now();
    const pendingUploads: Array<[string, ScannedLocalFile]> = [];
    for (const [key, file] of localFiles.entries()) {
      let retry = runtime.retries.get(key);
      if (retry && retry.size !== undefined && (retry.size !== file.size || retry.mtimeMs !== file.mtimeMs)) {
        runtime.retries.delete(key);
        retry = undefined;
      }
      if (retry && retry.nextAttemptAt > now) continue;
      const remote = remoteByKey.get(key);
      const changed = !remote || remote.size !== file.size || Math.trunc(remote.mtimeMs) < Math.trunc(file.mtimeMs);
      if (!changed) {
        journal.set(key, { relativePath: file.relativePath, size: file.size, mtimeMs: file.mtimeMs });
        runtime.retries.delete(key);
        continue;
      }
      pendingUploads.push([key, file]);
    }
    if (pendingUploads.length === 0 || signal.aborted) return;

    const batchController = new AbortController();
    const startedAt = Date.now();
    let dispatchedUploads = 0;
    const abortBatch = (): void => batchController.abort();
    signal.addEventListener('abort', abortBatch, { once: true });

    let nextIndex = 0;
    let activeWorkers = 0;
    let failed = false;
    let firstError: unknown;
    let completed = false;
    let resolveBatch: () => void = () => undefined;
    const batchDone = new Promise<void>((resolve) => { resolveBatch = resolve; });
    const finishBatch = (): void => {
      if (completed || activeWorkers > 0) return;
      if (!failed && !batchController.signal.aborted && nextIndex < pendingUploads.length) return;
      completed = true;
      resolveBatch();
    };

    const runWorker = async (): Promise<void> => {
      try {
        while (!failed && !batchController.signal.aborted) {
          if (activeWorkers > this._maxConcurrentUploads()) return;
          const next = pendingUploads[nextIndex++];
          if (!next) return;
          const [key, file] = next;
          const release = await this._acquireUploadSlot(batchController.signal);
          if (!release) return;
          try {
            if (failed || batchController.signal.aborted) return;
            dispatchedUploads += 1;
            await this._uploadOne(root, runtime, journal, key, file);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
              batchController.abort();
            }
            return;
          } finally {
            release();
          }
        }
      } finally {
        activeWorkers -= 1;
        if (!failed && !batchController.signal.aborted) ensureWorkers();
        finishBatch();
      }
    };

    const ensureWorkers = (): void => {
      if (failed || batchController.signal.aborted) {
        finishBatch();
        return;
      }
      const targetWorkers = Math.min(this._maxConcurrentUploads(), pendingUploads.length);
      while (activeWorkers < targetWorkers && nextIndex < pendingUploads.length) {
        activeWorkers += 1;
        void runWorker();
      }
      finishBatch();
    };

    this._uploadBatches.add(ensureWorkers);
    try {
      ensureWorkers();
      await batchDone;
    } finally {
      this._uploadBatches.delete(ensureWorkers);
      signal.removeEventListener('abort', abortBatch);
      this._log('[local-sync] lote de uploads finalizado', {
        arquivos: pendingUploads.length,
        despachados: dispatchedUploads,
        limite: this._maxConcurrentUploads(),
        ativos: this._activeUploads,
        aguardandoSlot: this._uploadSlotWaiters.length,
        duracaoMs: Math.max(0, Date.now() - startedAt),
        resultado: failed ? 'falha' : batchController.signal.aborted ? 'cancelado' : 'concluido',
      });
    }
    if (failed) throw firstError;
  }

  /** Wake active batches and FIFO slot waiters after a live transfer-limit change. */
  notifyConcurrencyChange(): void {
    for (const ensureWorkers of this._uploadBatches) ensureWorkers();
    this._wakeUploadSlotWaiters();
  }

  private _maxConcurrentUploads(): number {
    return clampTransfers(this._deps.getMaxConcurrent?.());
  }

  private async _acquireUploadSlot(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return null;
    if (this._activeUploads < this._maxConcurrentUploads() && this._uploadSlotWaiters.length === 0) {
      this._activeUploads += 1;
      return this._createUploadSlotRelease();
    }

    return new Promise<(() => void) | null>((resolve) => {
      const waiter: UploadSlotWaiter = {
        signal,
        resolve,
        onAbort: () => {
          const index = this._uploadSlotWaiters.indexOf(waiter);
          if (index >= 0) this._uploadSlotWaiters.splice(index, 1);
          signal.removeEventListener('abort', waiter.onAbort);
          resolve(null);
        },
      };
      this._uploadSlotWaiters.push(waiter);
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      if (signal.aborted) waiter.onAbort();
    });
  }

  private _createUploadSlotRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._releaseUploadSlot();
    };
  }

  private _releaseUploadSlot(): void {
    this._activeUploads = Math.max(0, this._activeUploads - 1);
    this._wakeUploadSlotWaiters();
  }

  private _wakeUploadSlotWaiters(): void {
    while (this._uploadSlotWaiters.length > 0 && this._activeUploads < this._maxConcurrentUploads()) {
      const next = this._uploadSlotWaiters.shift();
      if (!next) return;
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) {
        next.resolve(null);
        continue;
      }
      this._activeUploads += 1;
      next.resolve(this._createUploadSlotRelease());
    }
  }

  private async _uploadOne(
    root: LocalRootConfig,
    runtime: RootRuntime,
    journal: Map<string, LocalSyncJournalEntry>,
    key: string,
    file: ScannedLocalFile,
  ): Promise<void> {
    try {
      await this._deps.remote.uploadFile(
        joinRemotePath(root.remotePath, file.relativePath),
        file.absolutePath,
        file.size,
        file.mtimeMs,
      );
      journal.set(key, { relativePath: file.relativePath, size: file.size, mtimeMs: file.mtimeMs });
      runtime.retries.delete(key);
    } catch (error) {
      if (isLockedFileError(error) || isRetryableRemoteError(error)) {
        this._recordRetry(runtime, key, file.relativePath, (error as { retryAfterMs?: number })?.retryAfterMs, file.size, file.mtimeMs, error instanceof Error ? error.message : String(error));
        this._log('[local-sync] arquivo mantido pendente após falha transitória', { arquivo: file.relativePath, status: (error as { statusCode?: number })?.statusCode ?? null });
        return;
      }
      if (isPermanentRemoteFileError(error)) {
        this._recordPermanentFailure(runtime, key, file.relativePath, error, file.size, file.mtimeMs);
        return;
      }
      throw error;
    }
  }

  private _recordRetry(runtime: RootRuntime, key: string, relativePath: string, retryAfterMs?: number, size?: number, mtimeMs?: number, reason?: string): void {
    const maxAttempts = this._deps.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS;
    const previous = runtime.retries.get(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const cappedAttempts = Math.min(attempts, maxAttempts);
    if (attempts > maxAttempts) {
      this._log('[local-sync] limite de tentativas atingido; arquivo permanece pendente:', relativePath);
    }
    const backoffMs = computeBackoffMs(
      cappedAttempts,
      this._deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      this._deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS,
    );
    const jitterMs = Math.floor(Math.random() * Math.max(1, Math.min(1000, backoffMs * 0.2)));
    const delayMs = Math.max(backoffMs + jitterMs, Math.min(Number(retryAfterMs) || 0, 24 * 60 * 60 * 1000));
    runtime.retries.set(key, {
      relativePath,
      attempts: cappedAttempts,
      nextAttemptAt: this._now() + delayMs,
      kind: 'transient',
      ...(reason ? { reason: reason.replace(/\b\d{5,}:[A-Za-z0-9_-]{10,}\b/g, '[token]').slice(0, 500) } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    });
  }

  private _recordPermanentFailure(runtime: RootRuntime, key: string, relativePath: string, error: unknown, size?: number, mtimeMs?: number): void {
    const previous = runtime.retries.get(key);
    const attempts = Math.min((previous?.attempts ?? 0) + 1, this._deps.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS);
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\b\d{5,}:[A-Za-z0-9_-]{10,}\b/g, '[token]').slice(0, 500);
    runtime.retries.set(key, {
      relativePath,
      attempts,
      nextAttemptAt: this._now() + 5 * 60 * 1000,
      kind: 'permanent',
      reason,
      ...(size !== undefined ? { size } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    });
    this._log('[local-sync] falha permanente isolada; arquivo permanece pendente', { arquivo: relativePath, motivo: reason });
  }

  private _armNextRetryTimer(rootId: string, runtime: RootRuntime): void {
    if (runtime.retryTimer) {
      clearTimeout(runtime.retryTimer);
      runtime.retryTimer = null;
    }
    if (!runtime.retries.size) return;
    let earliest = Infinity;
    for (const entry of runtime.retries.values()) {
      if (entry.nextAttemptAt < earliest) earliest = entry.nextAttemptAt;
    }
    const waitMs = Math.max(0, earliest - this._now());
    runtime.retryTimer = setTimeout(() => {
      runtime.retryTimer = null;
      void this.syncRoot(rootId);
    }, waitMs);
    runtime.retryTimer.unref?.();
  }

  private async _propagateMirrorDeletes(
    root: LocalRootConfig,
    journal: Map<string, LocalSyncJournalEntry>,
    localFiles: Map<string, ScannedLocalFile>,
    remoteByKey: Map<string, LocalSyncRemoteFile>,
  ): Promise<void> {
    const toDelete: Array<{ key: string; relativePath: string }> = [];
    for (const [key, entry] of journal.entries()) {
      if (localFiles.has(key)) continue;
      if (!remoteByKey.has(key)) {
        journal.delete(key);
        continue;
      }
      toDelete.push({ key, relativePath: entry.relativePath });
    }
    const tripped = shouldTripDeleteCircuitBreaker(
      journal.size,
      toDelete.length,
      this._deps.circuitBreakerMinBaseline ?? DEFAULT_BREAKER_MIN_BASELINE,
      this._deps.circuitBreakerDeleteRatio ?? DEFAULT_BREAKER_DELETE_RATIO,
    );
    if (tripped) {
      throw new Error(`Circuit-breaker acionado: ${toDelete.length}/${journal.size} deleções locais em ${root.localPath}.`);
    }
    for (const item of toDelete) {
      await this._deps.remote.deleteFile(joinRemotePath(root.remotePath, item.relativePath));
      journal.delete(item.key);
      remoteByKey.delete(item.key);
    }
  }

  private async _downloadMirrorChanges(
    root: LocalRootConfig,
    runtime: RootRuntime,
    journal: Map<string, LocalSyncJournalEntry>,
    localFiles: Map<string, ScannedLocalFile>,
    remoteFiles: Iterable<LocalSyncRemoteFile>,
    policy: ExcludePolicy,
  ): Promise<void> {
    for (const remote of remoteFiles) {
      const localPath = resolveSafeLocalDownloadPath(root.localPath, remote.relativePath);
      if (policy.isExcluded(localPath, remote.relativePath)) continue;
      const key = pathKey(remote.relativePath);
      let retry = runtime.retries.get(key);
      if (retry && retry.size !== undefined && (retry.size !== remote.size || retry.mtimeMs !== remote.mtimeMs)) {
        runtime.retries.delete(key);
        retry = undefined;
      }
      if (retry && retry.nextAttemptAt > this._now()) continue;
      const local = localFiles.get(key);
      const shouldDownload = !local || Math.trunc(remote.mtimeMs) > Math.trunc(local.mtimeMs);
      if (!shouldDownload) continue;
      try {
        await this._deps.remote.downloadFile(joinRemotePath(root.remotePath, remote.relativePath), localPath, remote.mtimeMs, remote.size);
        journal.set(key, { relativePath: remote.relativePath, size: remote.size, mtimeMs: remote.mtimeMs });
        runtime.retries.delete(key);
      } catch (error) {
        if (isRetryableRemoteError(error)) {
          this._recordRetry(runtime, key, remote.relativePath, (error as { retryAfterMs?: number })?.retryAfterMs, remote.size, remote.mtimeMs, error instanceof Error ? error.message : String(error));
          this._log('[local-sync] download mantido pendente após falha transitória', { arquivo: remote.relativePath, status: (error as { statusCode?: number })?.statusCode ?? null });
          continue;
        }
        if (isPermanentRemoteFileError(error)) {
          this._recordPermanentFailure(runtime, key, remote.relativePath, error, remote.size, remote.mtimeMs);
          continue;
        }
        throw error;
      }
    }
  }
}
