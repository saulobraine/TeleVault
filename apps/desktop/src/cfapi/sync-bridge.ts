'use strict';
// CfApi Phase 2 bridge: turns local filesystem events inside the SyncRoot into
// CfApi state transitions and DriveServer uploads, keeping the sync-state table
// in lockstep with every operation. Filesystem, server, and sidecar are all
// injected so the bridge can run against fakes in tests.

import type { SyncState, SyncStateTracker } from './sync-state';
import { toCfInSyncState, decideDuringUpload, conflictCopyPath } from './sync-state';
import { isExcludedPath } from './sync-exclude';

/** Read-only index lookup: what fingerprint the index already holds for a path. */
export interface LocalIndexLookup {
  /** Size and mtime recorded in the index for `indexPath` ('/dir/file'), or null. */
  fingerprintOf(indexPath: string): { readonly size?: number; readonly mtimeMs?: number } | null;
}

/** Baseline of a successful upload, so the next boot finds the previous row. */
export interface UploadBaselineSink {
  recordUpload(upload: {
    readonly path: string;
    readonly fileId: string;
    readonly size: number;
    readonly mtimeMs: number;
  }): Promise<void> | void;
}

/** Minimal filesystem surface the watcher needs (injectable for tests). */
export interface WatchFs {
  stat(path: string): { isDirectory(): boolean; mtimeMs: number; size: number };
  exists(path: string): boolean;
}

/** Local file event kinds emitted by the SyncRoot watcher. */
export type LocalEventKind = 'create' | 'change' | 'rename' | 'delete';

export interface LocalEvent {
  readonly kind: LocalEventKind;
  readonly path: string;
  readonly fromPath?: string;
  /** True only for a confirmed CFAPI placeholder. False means ordinary local file. */
  readonly isPlaceholder?: boolean;
  /** Job-only local IndexStore CAS: null means the indexed path must still be absent. */
  readonly expectedIndexVersion?: string | null;
  readonly at: number;
}

export interface UploadConditions {
  /** Opaque local IndexStore version token; null means create-only. */
  readonly expectedIndexVersion?: string | null;
  /**
   * Optional single-use stream factory bound to an already-opened, identity-checked
   * file handle. When supplied, the uploader never reopens the path by name, so a
   * post-check path swap cannot redirect the read. Returns the declared size. The
   * stream may withhold EOF until an internal verification passes; the uploader must
   * not treat EOF as success until it is received.
   */
  readonly openStream?: () => Promise<{ stream: import('node:stream').Readable; size: number }>;
}

/** DriveServer call surface used by the bridge (a subset of the real class). */
export interface UploadBridge {
  uploadFile(path: string, conditions?: UploadConditions): Promise<{ fileId: string; encSize: number; size: number }>;
  deleteFile(path: string): Promise<void>;
  renameFile(from: string, to: string): Promise<void>;
  /** Uploads a local file as a sibling with the conflict-copy suffix. */
  conflictCopy(localPath: string, remoteName: string): Promise<{ fileId: string; encSize: number; size: number }>;
}
/** cldapi state surface used by the bridge (implemented by the Rust sidecar). */
export interface PlaceholderStateApi {
  setInSyncState(path: string, state: number): Promise<void>;
  /** Converts a freshly uploaded ordinary file into an IN_SYNC placeholder keeping its bytes. */
  convertFileToPlaceholder?(path: string): Promise<void>;
  /** Notifies Windows Explorer to refresh the icon overlay for one item. */
  notifyShellItem?(path: string): Promise<void>;
}

export interface SyncBridgeConfig {
  syncRootPath: string;
  fs: WatchFs;
  tracker: SyncStateTracker;
  uploads: UploadBridge;
  placeholders: PlaceholderStateApi;
  toCfInSyncState(state: SyncState): number;
  log: (...args: unknown[]) => void;
  now?: () => number;
  /** Called when DriveServer answers 503 with Retry-After (ms). */
  onServiceUnavailable?: (retryAfterMs: number) => void;
  /** Called when DriveServer reports an active upload lock (EUPLOADINPROGRESS). */
  onUploadInProgress?: (path: string) => void;
  /** Present in production: stops a file already in the index from being re-sent. */
  localIndex?: LocalIndexLookup;
  /** Present in production: persists the uploaded baseline into the sync journal. */
  uploadBaseline?: UploadBaselineSink;
  /** Circuit-breaker ceiling for delete events inside `deleteWindowMs`. */
  maxDeletesPerWindow?: number;
  /** Sliding window length (ms) for delete circuit-breaker. */
  deleteWindowMs?: number;
  /** Cooldown latch duration (ms) after the delete circuit-breaker trips. */
  deleteBreakerCooldownMs?: number;
}

function normalizePathKey(targetPath: string): string {
  const normalized = targetPath.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isServiceUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; httpStatus?: unknown };
  return candidate.code === 'ESERVICEUNAVAILABLE' || candidate.httpStatus === 503;
}

export function readRetryAfterMs(error: unknown, fallbackMs = 1000): number {
  if (!error || typeof error !== 'object') return fallbackMs;
  const value = Number((error as { retryAfterMs?: unknown }).retryAfterMs);
  if (!Number.isFinite(value) || value <= 0) return fallbackMs;
  return Math.round(value);
}

export function isUploadInProgressError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { code?: unknown }).code === 'EUPLOADINPROGRESS';
}

/**
 * SyncRoot-relative path ('dir/file') for an absolute path, or null when the
 * path is outside the root. The leading slash is not part of the result: both
 * the index ('/' + rel) and the journal (rel) start from it.
 */
export function syncRelativePath(syncRootPath: string, absPath: string): string | null {
  const root = syncRootPath.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const full = absPath.replace(/\\/g, '/');
  if (full.length <= root.length + 1) return null;
  if (!full.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return null;
  return full.slice(root.length + 1);
}

/** Absolute path of `rel` under the SyncRoot, normalized to forward slashes. */
export function joinSyncRoot(syncRootPath: string, rel: string): string {
  const root = syncRootPath.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const child = rel.replace(/^[\\/]+/, '').replace(/\\/g, '/');
  return `${root}/${child}`;
}

/** Paths an event touches: a rename claims both halves, everything else one. */
function touchedPaths(event: LocalEvent): string[] {
  return event.kind === 'rename' && event.fromPath ? [event.fromPath, event.path] : [event.path];
}

/** A dirty operation remembered for retry, keyed by the path it marked dirty. */
interface PendingOp {
  readonly kind: LocalEventKind;
  readonly path: string;
  readonly fromPath?: string;
  readonly isPlaceholder?: boolean;
  readonly expectedIndexVersion?: string | null;
  readonly startPath: string;
  readonly at: number;
}

/**
 * Short-lived dedupe cache for files already confirmed to match the local index.
 * Bounds memory and suppresses repeated identical skip logs within a window.
 */
const SKIP_CACHE_TTL_MS = 60_000;
const SKIP_CACHE_MAX_ENTRIES = 2_000;
const SKIP_LOG_WINDOW_MS = 5 * 60_000;
/** Hard cap on per-path sequence tracking to prevent unbounded growth in long sessions. */
export const PATH_SEQ_MAX_ENTRIES = 10_000;
export const DEFAULT_MAX_DELETES_PER_WINDOW = 50;
export const DEFAULT_DELETE_WINDOW_MS = 30_000;
export const DEFAULT_DELETE_BREAKER_COOLDOWN_MS = 5 * 60_000;

interface CachedFingerprintSkip {
  readonly size: number;
  readonly mtimeMs: number;
  readonly checkedAt: number;
  readonly loggedAt: number;
}

/**
 * Sentinel returned by a forward step that intentionally did not ship anything
 * yet (file still open for writing). Distinct from `null`, which means the
 * operation succeeded with no destination (a delete).
 */
const DEFERRED = Symbol('cfapi-deferred');
type ForwardResult = string | null | typeof DEFERRED;

/**
 * Applies a local event: marks not-in-sync, forwards the change, then marks
 * in-sync only after the placeholder write confirms. A failed forward leaves
 * the path not-in-sync with its original operation remembered, so retry replays
 * a delete as a delete instead of uploading a path that no longer exists.
 *
 * Every handle() call claims a fresh sequence for the paths it touches.
 * Completions from an older sequence are discarded, so an older upload that
 * finishes after a newer one failed cannot flip the path back to green.
 */
export class CfApiSyncBridge {
  private readonly _cfg: SyncBridgeConfig;
  private readonly _now: () => number;
  private _seq = 0;
  private readonly _pathSeq = new Map<string, number>();
  private readonly _pendingOps = new Map<string, PendingOp>();
  private readonly _inFlightUploads = new Map<string, Promise<SyncState>>();
  private readonly _dirtyWhileInFlight = new Map<string, LocalEvent>();
  private readonly _indexVersionConflicts = new Set<string>();
  private readonly _skipCache = new Map<string, CachedFingerprintSkip>();
  private readonly _deleteTimestamps: number[] = [];
  private readonly _maxDeletesPerWindow: number;
  private readonly _deleteWindowMs: number;
  private readonly _deleteBreakerCooldownMs: number;
  private _deleteBreakerUntil = 0;

  constructor(cfg: SyncBridgeConfig) {
    this._cfg = cfg;
    this._now = cfg.now ?? (() => Date.now());
    this._maxDeletesPerWindow = Math.max(1, Math.floor(cfg.maxDeletesPerWindow ?? DEFAULT_MAX_DELETES_PER_WINDOW));
    this._deleteWindowMs = Math.max(1, Math.floor(cfg.deleteWindowMs ?? DEFAULT_DELETE_WINDOW_MS));
    this._deleteBreakerCooldownMs = Math.max(1, Math.floor(cfg.deleteBreakerCooldownMs ?? DEFAULT_DELETE_BREAKER_COOLDOWN_MS));
  }

  /** Explicitly resets a tripped delete circuit-breaker and clears its window. */
  resetDeleteBreaker(): void {
    this._deleteBreakerUntil = 0;
    this._deleteTimestamps.length = 0;
  }

  hasPendingPath(path: string): boolean {
    return this._pendingOps.has(path);
  }

  hasInFlightUpload(path: string): boolean {
    return this._inFlightUploads.has(normalizePathKey(path));
  }

  consumeIndexVersionConflict(path: string): boolean {
    return this._indexVersionConflicts.delete(path);
  }

  async handle(event: LocalEvent): Promise<SyncState> {
    if (isExcludedPath(event.path)) return 'in-sync';
    const isUploadEvent = event.kind === 'create' || event.kind === 'change';
    const uploadKey = normalizePathKey(event.path);
    if (isUploadEvent) {
      const existing = this._inFlightUploads.get(uploadKey);
      if (existing) {
        // Record the latest event for replay after the active upload finishes,
        // and advance the sequence so the older in-flight upload cannot write
        // a false IN_SYNC over this newer edit. Return immediately instead of
        // awaiting `existing` (which deadlocks callers awaiting the newer edit).
        this._dirtyWhileInFlight.set(uploadKey, event);
        const paths = touchedPaths(event);
        const seq = ++this._seq;
        for (const p of paths) {
          this._pathSeq.delete(p);
          this._pathSeq.set(p, seq);
          this._indexVersionConflicts.delete(p);
        }
        this._prunePathSeq();
        return 'not-in-sync';
      }
    }
    const paths = touchedPaths(event);
    const seq = ++this._seq;
    for (const p of paths) {
      this._pathSeq.delete(p);
      this._pathSeq.set(p, seq);
      this._indexVersionConflicts.delete(p);
    }
    this._prunePathSeq();
    if (event.kind === 'rename') return this._handleRename(event, paths, seq);
    if (event.kind === 'delete') return this._handleDelete(event, paths, seq);
    const task = this._handleUpload(event, paths, seq);
    this._inFlightUploads.set(uploadKey, task);
    try {
      return await task;
    } finally {
      if (this._inFlightUploads.get(uploadKey) === task) {
        this._inFlightUploads.delete(uploadKey);
      }
      const followUp = this._dirtyWhileInFlight.get(uploadKey);
      if (followUp && !this._inFlightUploads.has(uploadKey)) {
        this._dirtyWhileInFlight.delete(uploadKey);
        void this.handle(followUp);
      }
    }
  }

  private _prunePathSeq(): void {
    if (this._pathSeq.size <= PATH_SEQ_MAX_ENTRIES) return;
    for (const key of this._pathSeq.keys()) {
      if (this._pathSeq.size <= PATH_SEQ_MAX_ENTRIES) return;
      if (this._pendingOps.has(key)) continue;
      this._pathSeq.delete(key);
    }
  }

  /** True once any path this operation owns has been claimed by a newer one. */
  private _isStale(paths: string[], seq: number): boolean {
    return paths.some((p) => this._pathSeq.get(p) !== seq);
  }

  private _handleUpload(event: LocalEvent, paths: string[], seq: number): Promise<SyncState> {
    return this._run(event, paths, seq, event.at || this._now(), async (at) => {
      // A file still open for writing elsewhere must not be shipped half-written.
      const action = await this._uploadAction(event.path, at);
      if (action === 'requeue') return DEFERRED;
      if (action === 'keep-remote') return null;
      if (action === 'conflict-copy') {
        return this._writeConflictCopy(event.path, at);
      }
      const local = this._diskFingerprint(event.path);
      if (!local) {
        this._skipCache.delete(event.path);
      }
      // Re-upload loop guard: the index already holds this exact version, so
      // there is nothing to send. Re-sending would delete the previous parts.
      if (local && this._shouldSkipAsIndexed(event.path, local)) {
        return event.path;
      }
      const conditions = event.expectedIndexVersion === undefined
        ? undefined
        : { expectedIndexVersion: event.expectedIndexVersion };
      const uploaded = await this._cfg.uploads.uploadFile(event.path, conditions);
      this._skipCache.delete(event.path);
      await this._recordUploadBaseline(event.path, uploaded?.fileId ?? '', local);
      return event.path;
    });
  }

  /** Local size+mtime of a file; null when it is gone, a directory or unreadable. */
  private _diskFingerprint(absPath: string): { size: number; mtimeMs: number } | null {
    try {
      if (!this._cfg.fs.exists(absPath)) return null;
      const stat = this._cfg.fs.stat(absPath);
      if (stat.isDirectory()) return null;
      if (!Number.isFinite(stat.size) || !Number.isFinite(stat.mtimeMs)) return null;
      return { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    } catch {
      return null;
    }
  }

  /**
   * Deduplicates repeated re-evaluations for the same (path, size, mtimeMs)
   * within a short TTL and suppresses duplicate skip logs within a window.
   */
  private _shouldSkipAsIndexed(absPath: string, local: { size: number; mtimeMs: number }): boolean {
    const now = this._now();
    const cached = this._skipCache.get(absPath);
    const sameFingerprint = cached !== undefined
      && cached.size === local.size
      && cached.mtimeMs === local.mtimeMs;
    if (sameFingerprint && now - cached.checkedAt < SKIP_CACHE_TTL_MS) {
      if (now - cached.loggedAt >= SKIP_LOG_WINDOW_MS) {
        this._logIndexedSkip(absPath);
        this._recordSkipCache(absPath, { ...cached, loggedAt: now }, now);
      }
      return true;
    }
    this._skipCache.delete(absPath);
    if (!this._isIndexedWithSameFingerprint(absPath, local)) return false;
    const shouldLog = !sameFingerprint || now - cached.loggedAt >= SKIP_LOG_WINDOW_MS;
    const loggedAt = shouldLog ? now : cached.loggedAt;
    if (shouldLog) this._logIndexedSkip(absPath);
    this._recordSkipCache(absPath, {
      size: local.size,
      mtimeMs: local.mtimeMs,
      checkedAt: now,
      loggedAt,
    }, now);
    return true;
  }

  private _logIndexedSkip(absPath: string): void {
    // Loud on purpose on first occurrence (or after fingerprint change / window):
    // without this line a wrong "in-sync" looks like a silent upload drop.
    this._cfg.log('CfApi sync: já no índice com mesma impressão digital, sem reenvio:', absPath);
  }

  private _recordSkipCache(absPath: string, entry: CachedFingerprintSkip, now: number): void {
    this._skipCache.delete(absPath);
    if (this._skipCache.size >= SKIP_CACHE_MAX_ENTRIES) {
      this._pruneSkipCache(now);
    }
    this._skipCache.set(absPath, entry);
  }

  private _pruneSkipCache(now: number): void {
    for (const [cachedPath, entry] of this._skipCache) {
      if (now - entry.checkedAt >= SKIP_CACHE_TTL_MS) {
        this._skipCache.delete(cachedPath);
      }
    }
    if (this._skipCache.size < SKIP_CACHE_MAX_ENTRIES) return;
    const oldestKey = this._skipCache.keys().next().value;
    if (oldestKey !== undefined) {
      this._skipCache.delete(oldestKey);
    }
  }

  /** Same rule the planner uses: equal size+mtime means the file did not change. */
  private _isIndexedWithSameFingerprint(absPath: string, local: { size: number; mtimeMs: number }): boolean {
    const localIndex = this._cfg.localIndex;
    if (!localIndex) return false;
    const relPath = syncRelativePath(this._cfg.syncRootPath, absPath);
    if (!relPath) return false;
    const node = localIndex.fingerprintOf(`/${relPath}`);
    if (!node || typeof node.size !== 'number' || typeof node.mtimeMs !== 'number') return false;
    return node.size === local.size && Math.trunc(node.mtimeMs) === local.mtimeMs;
  }

  /** Persists the just-uploaded baseline so the next boot sees a known file. */
  private async _recordUploadBaseline(
    absPath: string,
    fileId: string,
    local: { size: number; mtimeMs: number } | null,
  ): Promise<void> {
    const sink = this._cfg.uploadBaseline;
    if (!sink || !local) return;
    const relPath = syncRelativePath(this._cfg.syncRootPath, absPath);
    if (!relPath) return;
    try {
      await sink.recordUpload({ path: relPath, fileId, size: local.size, mtimeMs: local.mtimeMs });
    } catch (error) {
      // A failed baseline write must not fail an upload that already landed.
      this._cfg.log('CfApi sync: falha ao gravar a linha de base do journal:', relPath, (error as Error).message);
    }
  }

  /**
   * Preserves the local version beside the remote one. The original name keeps
   * the remote content; the local edit lands as `(conflito ...)` sibling, so
   * neither side is lost.
   */
  private async _writeConflictCopy(path: string, at: number): Promise<string> {
    const copy = conflictCopyPath(path, at);
    this._cfg.log('CfApi sync: conflito detectado, preservando cópia local:', copy);
    await this._cfg.uploads.conflictCopy(path, copy);
    this._cfg.tracker.mark(copy, 'in-sync', this._now());
    return path;
  }

  /**
   * Decides what to do when the file was already dirty when the event fired.
   * The tracker knows whether this path had an upload in flight; an open handle
   * or a newer local write forces a requeue rather than a truncated upload.
   */
  private async _uploadAction(path: string, at: number): Promise<'upload' | 'requeue' | 'conflict-copy' | 'keep-remote'> {
    // Refresh the observation fields from disk before deciding: the tracker's
    // lastChangeAt is what tells a real edit from a stale in-memory entry.
    const watchFs = this._cfg.fs as {
      isOpenForWriting?: (p: string) => boolean;
      isOpenForWritingAsync?: (p: string) => Promise<boolean>;
      existsAsync?: (p: string) => Promise<boolean>;
      statAsync?: (p: string) => Promise<{ mtimeMs: number }>;
    };
    let openHandle = false;
    try {
      if (typeof watchFs.isOpenForWritingAsync === 'function') {
        openHandle = await watchFs.isOpenForWritingAsync(path);
      } else if (typeof watchFs.isOpenForWriting === 'function') {
        openHandle = watchFs.isOpenForWriting(path);
      }
      let stat: { mtimeMs: number } | null = null;
      if (typeof watchFs.existsAsync === 'function' && typeof watchFs.statAsync === 'function') {
        stat = (await watchFs.existsAsync(path)) ? await watchFs.statAsync(path) : null;
      } else {
        stat = this._cfg.fs.exists(path) ? this._cfg.fs.stat(path) : null;
      }
      this._cfg.tracker.observeLocalChange(path, stat ? stat.mtimeMs : null, openHandle);
    } catch {
      // A vanished file is handled by the delete path, not here.
      return 'upload';
    }
    const entry = this._cfg.tracker.entryOf(path);
    if (!entry) return 'upload';
    const action = decideDuringUpload({
      localChangedAt: entry.lastChangeAt ?? null,
      remoteChangedAt: entry.remoteChangeAt ?? null,
      uploadStartedAt: at,
      hasOpenHandle: entry.openHandle === true,
    });
    // 'noop' means nothing changed under us: ship the file normally.
    return action === 'noop' ? 'upload' : action;
  }

  private _allowDelete(absPath: string, now: number): boolean {
    if (now < this._deleteBreakerUntil) {
      this._cfg.log(
        `[WARN] CfApi sync: circuit-breaker de delete em cooldown (${this._deleteBreakerUntil - now}ms restantes), bloqueando delete:`,
        absPath,
      );
      return false;
    }
    const cutoff = now - this._deleteWindowMs;
    while (this._deleteTimestamps.length > 0 && this._deleteTimestamps[0] <= cutoff) {
      this._deleteTimestamps.shift();
    }
    if (this._deleteTimestamps.length >= this._maxDeletesPerWindow) {
      this._deleteBreakerUntil = now + this._deleteBreakerCooldownMs;
      this._cfg.log(
        `[WARN] CfApi sync: circuit-breaker de delete acionado (${this._deleteTimestamps.length}/${this._maxDeletesPerWindow} em ${this._deleteWindowMs}ms; cooldown ${this._deleteBreakerCooldownMs}ms), bloqueando delete:`,
        absPath,
      );
      return false;
    }
    this._deleteTimestamps.push(now);
    return true;
  }

  private _handleDelete(event: LocalEvent, paths: string[], seq: number): Promise<SyncState> {
    if (this._isStale(paths, seq)) return Promise.resolve('not-in-sync');
    const now = this._now();
    if (!this._allowDelete(event.path, now)) {
      return Promise.resolve('not-in-sync');
    }
    this._cfg.log('CfApi sync: processando delete:', event.path);
    return this._run(event, paths, seq, event.at || now, async () => {
      await this._cfg.uploads.deleteFile(event.path);
      this._skipCache.delete(event.path);
      this._cfg.tracker.forget(event.path);
      return null;
    });
  }

  private _handleRename(event: LocalEvent, paths: string[], seq: number): Promise<SyncState> {
    const from = event.fromPath ?? event.path;
    return this._run(event, paths, seq, event.at || this._now(), async () => {
      await this._cfg.uploads.renameFile(from, event.path);
      this._skipCache.delete(from);
      this._skipCache.delete(event.path);
      this._cfg.tracker.move(from, event.path);
      return event.path;
    });
  }

  /**
   * NOT_IN_SYNC is written inside the try, so a sidecar rejection surfaces as a
   * handled failure (path stays dirty) rather than an unhandled rejection.
   * A pending op is keyed by `startPath` — the path actually marked dirty — so
   * retry finds it again even when a rename never reached its destination.
   */
  private async _run(
    event: LocalEvent,
    paths: string[],
    seq: number,
    at: number,
    forward: (at: number) => Promise<ForwardResult>,
  ): Promise<SyncState> {
    const startPath = event.kind === 'rename' && event.fromPath ? event.fromPath : event.path;
    const op: PendingOp = {
      kind: event.kind,
      path: event.path,
      fromPath: event.fromPath,
      isPlaceholder: event.isPlaceholder,
      expectedIndexVersion: event.expectedIndexVersion,
      startPath,
      at,
    };
    // deleteCompleted runs after Windows removes the local entry, so its metadata
    // handle no longer exists. Skip CFAPI state writes and continue the remote DELETE.
    const shouldWritePlaceholderState = event.kind !== 'delete' && event.isPlaceholder !== false;
    try {
      if (this._isStale(paths, seq)) return 'not-in-sync';
      if (shouldWritePlaceholderState) await this._writePlaceholder(startPath, 'not-in-sync');
      this._cfg.tracker.mark(startPath, 'not-in-sync', at);
      this._pendingOps.set(startPath, op);
      const finalPath = await forward(at);
      // DEFERRED keeps the path dirty on purpose: the file is still being
      // written, so a retry must run once the writer releases it.
      if (finalPath === DEFERRED) {
        this._cfg.log('CfApi sync: adiando envio (arquivo em escrita):', event.path);
        return 'not-in-sync';
      }
      if (finalPath === null) {
        this._pendingOps.delete(startPath);
        return 'in-sync';
      }
      // The forward may have been overtaken: only the newest owner goes green.
      if (this._isStale(paths, seq)) return 'not-in-sync';
      if (shouldWritePlaceholderState) {
        await this._writePlaceholder(finalPath, 'in-sync');
      } else if (event.kind === 'create' || event.kind === 'change') {
        await this._convertUploadedOrdinaryFile(finalPath);
      }
      this._cfg.tracker.mark(finalPath, 'in-sync', this._now());
      this._pendingOps.delete(startPath);
      return 'in-sync';
    } catch (e) {
      if (isUploadInProgressError(e)) {
        if (!this._isStale(paths, seq)) {
          this._cfg.tracker.mark(startPath, 'not-in-sync', this._now());
          this._pendingOps.set(startPath, op);
          this._cfg.onUploadInProgress?.(event.path);
        }
        return 'not-in-sync';
      }
      const code = e && typeof e === 'object' && 'code' in e ? String((e as { code?: unknown }).code) : '';
      const httpStatus = e && typeof e === 'object' && 'httpStatus' in e ? String((e as { httpStatus?: unknown }).httpStatus) : '';
      const indexVersionConflict = event.expectedIndexVersion !== undefined && code === 'EINDEXVERSIONCONFLICT';
      this._cfg.log('CfApi sync: operação falhou:', event.kind, event.path, (e as Error).message, `code=${code || '-'} httpStatus=${httpStatus || '-'}`);
      if (!this._isStale(paths, seq)) {
        this._cfg.tracker.mark(startPath, 'not-in-sync', this._now());
        if (indexVersionConflict) {
          // The job's local IndexStore version changed during transfer; do not
          // retry with the stale compare token.
          this._pendingOps.delete(startPath);
          this._indexVersionConflicts.add(startPath);
        } else {
          this._pendingOps.set(startPath, op);
        }
      }
      if (isServiceUnavailableError(e)) {
        this._cfg.onServiceUnavailable?.(readRetryAfterMs(e));
      }
      return 'not-in-sync';
    }
  }

  /** Writes the placeholder state; a rejection here must leave the path dirty. */
  private async _writePlaceholder(path: string, state: SyncState): Promise<void> {
    if (state === 'unknown') return;
    try {
      await this._cfg.placeholders.setInSyncState(path, this._cfg.toCfInSyncState(state));
    } catch (e) {
      // 0x80070178 (ERROR_NOT_A_CLOUD_FILE): the path stopped being a placeholder
      // between observation and write. Nothing to mark; not a failure.
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('80070178') || /arquivo n[ãa]o [ée]/i.test(msg) || /not a cloud file/i.test(msg)) {
        this._cfg.log('CfApi sync: setInSyncState ignorado (não é placeholder):', path, msg);
        return;
      }
      throw e;
    }
  }

  /** Converts a confirmed-uploaded ordinary file into an IN_SYNC placeholder and refreshes its icon. */
  private async _convertUploadedOrdinaryFile(path: string): Promise<void> {
    const convert = this._cfg.placeholders.convertFileToPlaceholder;
    if (typeof convert !== 'function') return;
    try {
      await convert.call(this._cfg.placeholders, path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this._cfg.log('CfApi sync: convertFileToPlaceholder pós-upload falhou:', path, msg);
      return;
    }
    const notify = this._cfg.placeholders.notifyShellItem;
    if (typeof notify !== 'function') return;
    try {
      await notify.call(this._cfg.placeholders, path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this._cfg.log('CfApi sync: notifyShellItem pós-upload falhou:', path, msg);
    }
  }

  /** Replays one dirty path with its original operation kind for a foreground job retry. */
  async retryPath(path: string): Promise<SyncState> {
    const op = this._pendingOps.get(path);
    if (!op) return this._cfg.tracker.stateOf(path);
    if (this._cfg.tracker.stateOf(op.startPath) !== 'not-in-sync') return this._cfg.tracker.stateOf(op.startPath);
    return this.handle({
      kind: op.kind,
      path: op.path,
      fromPath: op.fromPath,
      isPlaceholder: op.isPlaceholder,
      expectedIndexVersion: op.expectedIndexVersion,
      at: this._now(),
    });
  }

  /** Replays every dirty path with its original operation kind. */
  async retryPending(): Promise<{ retried: number; recovered: number }> {
    let retried = 0;
    let recovered = 0;
    for (const op of [...this._pendingOps.values()]) {
      if (this._cfg.tracker.stateOf(op.startPath) !== 'not-in-sync') continue;
      retried++;
      const state = await this.handle({
        kind: op.kind,
        path: op.path,
        fromPath: op.fromPath,
        isPlaceholder: op.isPlaceholder,
        expectedIndexVersion: op.expectedIndexVersion,
        at: this._now(),
      });
      if (state === 'in-sync') recovered++;
    }
    return { retried, recovered };
  }
}
