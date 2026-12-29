'use strict';
// CfApi Phase 3: lifecycle that wires watcher -> bridge and keeps retries alive.
// Every collaborator is injected so tests drive it with fakes; nothing here
// touches Electron, the sidecar process, or a real SyncRoot.

import { CfApiSyncBridge, joinSyncRoot } from './sync-bridge';
import type {
  LocalEvent,
  LocalEventKind,
  LocalIndexLookup,
  PlaceholderStateApi,
  UploadBaselineSink,
  UploadBridge,
  WatchFs,
} from './sync-bridge';
import { SyncStateTracker, toCfInSyncState } from './sync-state';
import { SyncRootWatcher } from './watcher';
import type { SyncRootWatcherFsOps } from './watcher';
import { clampTransfers } from '../tuning';

export type SidecarLifecycleEvent =
  | { event: 'fileClosed'; path: string; modified?: boolean; deleted?: boolean; isPlaceholder?: boolean }
  | { event: 'deleteCompleted'; path: string; isDir?: boolean }
  | { event: 'renameCompleted'; fromPath: string; path: string; isDir?: boolean };

export interface CfApiLifecycleConfig {
  syncRootPath: string;
  fs: WatchFs;
  uploads: UploadBridge;
  placeholders: PlaceholderStateApi;
  log: (...args: unknown[]) => void;
  now?: () => number;
  /** How often dirty paths are replayed. Default 60 s. */
  retryIntervalMs?: number;
  /** Window used to deduplicate watcher and sidecar kernel events. Default 500 ms. */
  dedupWindowMs?: number;
  maxDepth?: number;
  debounceMs?: number;
  /** Live cap of simultaneous bridge passes; excess events wait in FIFO. */
  getMaxConcurrent?: () => number;
  maxConcurrent?: number;
  isPlaceholder?: (filePath: string) => Promise<boolean | null>;
  suppressed?: { isSuppressed(relPath: string): boolean };
  /** Index lookup that keeps an already-indexed file from being re-uploaded. */
  localIndex?: LocalIndexLookup;
  /** Journal baseline written after every successful upload. */
  uploadBaseline?: UploadBaselineSink;
  /** Injectable watcher I/O for deterministic lifecycle tests. */
  watcherFsOps?: SyncRootWatcherFsOps;
}

// F4: hard cap for the dedup map (see _recordEvent sweep).
const RECENT_EVENTS_MAX = 8192;
const SERVICE_UNAVAILABLE_MAX_BACKOFF_MS = 60_000;
const SERVICE_UNAVAILABLE_MAX_STREAK = 6;
const UPLOAD_IN_PROGRESS_RETRY_MS = 1500;

function resolveSyncPath(syncRootPath: string, candidatePath: string): string {
  const normalizedRoot = syncRootPath.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const normalizedCandidate = candidatePath.replace(/\\/g, '/');
  if (normalizedCandidate.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
    return normalizedCandidate;
  }
  return joinSyncRoot(syncRootPath, candidatePath);
}

function toLocalEvent(syncRootPath: string, event: SidecarLifecycleEvent, at: number): LocalEvent | null {
  if (event.event === 'fileClosed' && (event.modified === false || event.deleted === true)) return null;
  if (event.event === 'fileClosed') return { kind: 'change', path: resolveSyncPath(syncRootPath, event.path), isPlaceholder: event.isPlaceholder ?? true, at };
  if (event.event === 'deleteCompleted') return { kind: 'delete', path: resolveSyncPath(syncRootPath, event.path), at };
  return {
    kind: 'rename',
    fromPath: resolveSyncPath(syncRootPath, event.fromPath),
    path: resolveSyncPath(syncRootPath, event.path),
    at,
  };
}

export interface CfApiLifecycleStatus {
  readonly running: boolean;
  readonly watching: number;
  readonly pendingOps: number;
  readonly lastRetry: number | null;
  readonly busy: boolean;
  readonly queuedEvents: number;
}

/** Owns the watcher, the bridge and the retry timer for one mounted SyncRoot. */
export class CfApiLifecycle {
  private readonly _cfg: CfApiLifecycleConfig;
  private readonly _tracker: SyncStateTracker;
  private readonly _bridge: CfApiSyncBridge;
  private readonly _watcher: SyncRootWatcher;
  private readonly _retryIntervalMs: number;
  private readonly _dedupWindowMs: number;
  private readonly _inFlight = new Set<Promise<unknown>>();
  private readonly _recentEvents = new Map<string, { kind: LocalEventKind; at: number; mtimeMs: number | null }>();
  private _retryTimer: ReturnType<typeof setInterval> | null = null;
  private _fastRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private _serviceUnavailableStreak = 0;
  private _serviceUnavailableUntil = 0;
  private _lastRetry: number | null = null;
  private _running = false;
  private _scanExclusive = false;
  private readonly _deferredEvents: Array<{ event: LocalEvent; fromSidecar: boolean }> = [];
  private readonly _preStartEvents: LocalEvent[] = [];
  private readonly _waitingEvents: Array<{ event: LocalEvent; fromSidecar: boolean; resolve: (v: boolean) => void }> = [];

  constructor(cfg: CfApiLifecycleConfig) {
    this._cfg = cfg;
    this._retryIntervalMs = cfg.retryIntervalMs ?? 60_000;
    this._dedupWindowMs = cfg.dedupWindowMs ?? 500;
    this._tracker = new SyncStateTracker();
    this._bridge = new CfApiSyncBridge({
      syncRootPath: cfg.syncRootPath,
      fs: cfg.fs,
      tracker: this._tracker,
      uploads: cfg.uploads,
      placeholders: cfg.placeholders,
      toCfInSyncState,
      log: cfg.log,
      now: cfg.now,
      onServiceUnavailable: (retryAfterMs) => this._scheduleServiceUnavailableBackoff(retryAfterMs),
      onUploadInProgress: () => this._scheduleFastRetry(UPLOAD_IN_PROGRESS_RETRY_MS),
      localIndex: cfg.localIndex,
      uploadBaseline: cfg.uploadBaseline,
    });
    this._watcher = new SyncRootWatcher({
      syncRootPath: cfg.syncRootPath,
      onEvent: (event) => this._onLocalEvent(event),
      log: cfg.log,
      maxDepth: cfg.maxDepth,
      debounceMs: cfg.debounceMs,
      isPlaceholder: cfg.isPlaceholder,
      now: cfg.now,
      suppressed: cfg.suppressed,
      fsOps: cfg.watcherFsOps,
    });
  }

  start(): void {
    if (this._running) return;
    this._running = true;
    this._watcher.start();
    this._retryTimer = setInterval(() => { this._retry(); }, this._retryIntervalMs);
    if (typeof this._retryTimer.unref === 'function') this._retryTimer.unref();
    // Drain events forwarded before start() (boot discovery races the
    // deferred lifecycle.start in CfApiRuntime). Without this they were
    // silently dropped and the periodic baseline hid the pending file.
    const buffered = this._preStartEvents.splice(0);
    for (const event of buffered) void this._dispatch(event, true);
  }

  /** Stops watching and waits for every event already in flight. */
  async stop(): Promise<void> {
    this._preStartEvents.length = 0;
    if (!this._running) return;
    this._running = false;
    this._watcher.stop();
    this._deferredEvents.length = 0;
    for (const waiting of this._waitingEvents.splice(0)) waiting.resolve(false);
    if (this._retryTimer) {
      clearInterval(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._fastRetryTimer) {
      clearTimeout(this._fastRetryTimer);
      this._fastRetryTimer = null;
    }
    this._serviceUnavailableStreak = 0;
    this._serviceUnavailableUntil = 0;
    while (this._inFlight.size) await Promise.allSettled([...this._inFlight]);
  }

  status(): CfApiLifecycleStatus {
    return {
      running: this._running,
      watching: this._watcher.watching,
      pendingOps: this._tracker.pendingPaths().length,
      lastRetry: this._lastRetry,
      busy: this.hasInFlightWork(),
      queuedEvents: this._waitingEvents.length + this._deferredEvents.length,
    };
  }

  hasInFlightWork(): boolean {
    // Dirty-but-idle paths are handled by retryPending and must not starve the
    // periodic reconciliation of unrelated files.
    return this._inFlight.size > 0 || this._waitingEvents.length > 0 || this._scanExclusive;
  }

  /** Wakes FIFO waiters after the live limit rises (mirrors VfsDirtyDrainer). */
  notifyConcurrencyChange(): void {
    this._drainWaiting();
  }

  hasPendingPath(path: string): boolean {
    return this._bridge.hasPendingPath(path);
  }

  consumeIndexVersionConflict(path: string): boolean {
    return this._bridge.consumeIndexVersionConflict(path);
  }

  async retryPendingPath(path: string): Promise<boolean> {
    if (!this._running || this._scanExclusive || this._inFlight.size > 0) return false;
    const task = this._bridge.retryPath(path)
      .then((state) => state === 'in-sync')
      .catch((error: unknown) => {
        this._cfg.log('CfApi sync retry:', path, (error as Error).message);
        return false;
      })
      .finally(() => { this._inFlight.delete(task); });
    this._inFlight.add(task);
    return task;
  }

  async runExclusiveScan<T>(work: () => Promise<T>): Promise<{ acquired: false } | { acquired: true; value: T }> {
    if (!this._running || this.hasInFlightWork()) return { acquired: false };
    this._scanExclusive = true;
    try {
      return { acquired: true, value: await work() };
    } finally {
      this._scanExclusive = false;
      const deferred = this._deferredEvents.splice(0);
      for (const item of deferred) void this._dispatch(item.event, item.fromSidecar);
    }
  }

  handleSidecarEvent(event: SidecarLifecycleEvent): Promise<void> {
    const now = (this._cfg.now ?? Date.now)();
    const localEvent = toLocalEvent(this._cfg.syncRootPath, event, now);
    if (!localEvent) return Promise.resolve();
    if (!this._running) {
      // Boot discovery can forward before start() (runtime defers it to
      // setImmediate). Buffer instead of dropping: start() drains these.
      this._preStartEvents.push(localEvent);
      return Promise.resolve();
    }
    return this._dispatch(localEvent, true).then(() => undefined);
  }

  handlePeriodicEvent(event: LocalEvent): Promise<boolean> {
    if (!this._running || this._bridge.hasPendingPath(event.path)) return Promise.resolve(false);
    return this._dispatch(event, false);
  }

  private _onLocalEvent(event: LocalEvent): void {
    void this._dispatch(event, false);
  }

  private _eventKey(targetPath: string): string {
    const normalized = targetPath.replace(/\\/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }

  private async _readMtimeMs(targetPath: string): Promise<number | null> {
    const watchFs = this._cfg.fs as {
      exists(path: string): boolean;
      stat(path: string): { mtimeMs: number };
      existsAsync?: (path: string) => Promise<boolean>;
      statAsync?: (path: string) => Promise<{ mtimeMs: number }>;
    };
    try {
      if (typeof watchFs.existsAsync === 'function' && typeof watchFs.statAsync === 'function') {
        if (!(await watchFs.existsAsync(targetPath))) return null;
        return (await watchFs.statAsync(targetPath)).mtimeMs;
      }
      if (!watchFs.exists(targetPath)) return null;
      return watchFs.stat(targetPath).mtimeMs;
    } catch {
      return null;
    }
  }

  private _isDuplicateEvent(event: LocalEvent, mtimeMs: number | null): boolean {
    const entry = this._recentEvents.get(this._eventKey(event.path));
    if (!entry) return false;
    if (event.at - entry.at >= this._dedupWindowMs) return false;
    const sameUploadFamily = (entry.kind === 'create' || entry.kind === 'change')
      && (event.kind === 'create' || event.kind === 'change');
    if (!sameUploadFamily && entry.kind !== event.kind) return false;
    if (sameUploadFamily && mtimeMs !== null && entry.mtimeMs !== null && mtimeMs !== entry.mtimeMs) {
      return false;
    }
    return true;
  }

  private _recordEvent(event: LocalEvent, mtimeMs: number | null): void {
    this._recentEvents.set(this._eventKey(event.path), { kind: event.kind, at: event.at, mtimeMs });
    if (event.kind === 'rename' && event.fromPath) {
      this._recentEvents.set(this._eventKey(event.fromPath), { kind: 'delete', at: event.at, mtimeMs: null });
    }
    // F4: dedup entries were never pruned. Entries older than the dedup
    // window cannot dedup anything (the check already treats them as
    // absent), so sweeping them is behavior-identical; the hard cap only
    // bounds pathological path churn (an evicted entry just allows one
    // extra bridge pass, never drops an event).
    const cutoff = event.at - this._dedupWindowMs;
    for (const [key, entry] of this._recentEvents) {
      if (entry.at < cutoff) this._recentEvents.delete(key);
    }
    while (this._recentEvents.size > RECENT_EVENTS_MAX) {
      const oldest = this._recentEvents.keys().next().value;
      if (oldest === undefined) break;
      this._recentEvents.delete(oldest);
    }
  }

  private async _dispatch(event: LocalEvent, fromSidecar: boolean): Promise<boolean> {
    if (!this._running) return false;
    if (this._scanExclusive) {
      this._deferredEvents.push({ event, fromSidecar });
      return false;
    }
    const mtimeMs = event.kind === 'create' || event.kind === 'change' ? await this._readMtimeMs(event.path) : null;
    if (!this._running) return false;
    if (this._scanExclusive) {
      this._deferredEvents.push({ event, fromSidecar });
      return false;
    }
    if (this._isDuplicateEvent(event, mtimeMs)) {
      return this._tracker.stateOf(event.path) === 'in-sync';
    }
    this._recordEvent(event, mtimeMs);
    if (fromSidecar && event.kind !== 'create') {
      this._watcher.acknowledgeExternalEvent(event.kind, event.path, event.fromPath);
    }
    // Producer cap (P0): at most transfersSimultaneas bridge passes run at
    // once; excess events wait FIFO instead of opening unbounded PUTs.
    if (this._inFlight.size >= this._maxConcurrent()) {
      return new Promise<boolean>((resolve) => {
        this._waitingEvents.push({ event, fromSidecar, resolve });
      });
    }
    return this._track(event);
  }

  /** Runs one bridge pass; a failure is logged and the path stays dirty. */
  private _track(event: LocalEvent): Promise<boolean> {
    const task = this._bridge
      .handle(event)
      .then((state) => {
        if (state === 'in-sync') {
          this._serviceUnavailableStreak = 0;
          this._serviceUnavailableUntil = 0;
        }
        return state === 'in-sync';
      })
      .catch((e: unknown) => {
        this._cfg.log('CfApi sync:', event.kind, event.path, (e as Error).message);
        return false;
      })
      .finally(() => {
        this._inFlight.delete(task);
        this._drainWaiting();
      });
    this._inFlight.add(task);
    return task;
  }

  private _maxConcurrent(): number {
    const raw = this._cfg.getMaxConcurrent ? this._cfg.getMaxConcurrent() : this._cfg.maxConcurrent;
    return clampTransfers(raw);
  }

  private _scheduleServiceUnavailableBackoff(retryAfterMs: number): void {
    if (!this._running) return;
    const now = (this._cfg.now ?? Date.now)();
    // Increment the streak at most once per active backoff window so concurrent
    // 503 responses in one burst do not jump straight to the 60s ceiling.
    if (now >= this._serviceUnavailableUntil) {
      this._serviceUnavailableStreak = Math.min(SERVICE_UNAVAILABLE_MAX_STREAK, this._serviceUnavailableStreak + 1);
    }
    const baseMs = Math.max(1000, Math.round(retryAfterMs));
    const delayMs = Math.min(
      SERVICE_UNAVAILABLE_MAX_BACKOFF_MS,
      baseMs * Math.pow(2, Math.max(0, this._serviceUnavailableStreak - 1)),
    );
    this._serviceUnavailableUntil = Math.max(this._serviceUnavailableUntil, now + delayMs);
    this._scheduleFastRetry(delayMs);
  }

  private _scheduleFastRetry(delayMs: number): void {
    if (!this._running || this._fastRetryTimer) return;
    const waitMs = Math.max(100, Math.round(delayMs));
    this._fastRetryTimer = setTimeout(() => {
      this._fastRetryTimer = null;
      this._retry();
    }, waitMs);
    if (typeof this._fastRetryTimer.unref === 'function') this._fastRetryTimer.unref();
  }

  private _drainWaiting(): void {
    const now = (this._cfg.now ?? Date.now)();
    if (this._serviceUnavailableUntil > now) return;
    while (this._running && !this._scanExclusive && this._waitingEvents.length > 0 && this._inFlight.size < this._maxConcurrent()) {
      const next = this._waitingEvents.shift()!;
      void this._track(next.event).then(next.resolve);
    }
  }

  private _retry(): void {
    if (!this._running || this._scanExclusive || this._inFlight.size > 0) return;
    const now = (this._cfg.now ?? Date.now)();
    if (this._serviceUnavailableUntil > now) {
      this._scheduleFastRetry(this._serviceUnavailableUntil - now);
      return;
    }
    this._lastRetry = now;
    const task = this._bridge
      .retryPending()
      .then((result) => {
        if (result.retried > 0) {
          this._cfg.log(`CfApi retry: ${result.recovered}/${result.retried} recuperado(s).`);
        }
      })
      .catch((e: unknown) => {
        this._cfg.log('CfApi retry falhou:', (e as Error).message);
      })
      .finally(() => { this._inFlight.delete(task); });
    this._inFlight.add(task);
  }
}
