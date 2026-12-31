'use strict';
// Recursive watcher over the SyncRoot. Uses fs.watch with per-directory handles
// (recursive watch is unreliable on Linux and for network/odd volumes on
// Windows), debounces bursts, and normalizes rename pairing (fs.watch emits a
// rename for both halves of a move without telling which is which).

import fs = require('node:fs');
import path = require('node:path');
import type { LocalEvent } from './sync-bridge';
import { isExcludedPath } from './sync-exclude';

export interface SyncRootWatcherFsOps {
  watch: typeof fs.watch;
  readdirSync: typeof fs.readdirSync;
  statSync: typeof fs.statSync;
  readdir?: typeof fs.promises.readdir;
  stat?: typeof fs.promises.stat;
  lstat?: typeof fs.promises.lstat;
}

export interface SyncRootWatcherOptions {
  syncRootPath: string;
  onEvent: (event: LocalEvent) => void;
  log?: (...args: unknown[]) => void;
  /** Directory-depth cap so a runaway tree cannot spawn unlimited handles. */
  maxDepth?: number;
  suppressed?: { isSuppressed(relPath: string): boolean };
  debounceMs?: number;
  now?: () => number;
  /** Single recursive root watch (default on win32) to avoid per-directory handles. */
  recursive?: boolean;
  /** Async Cloud Files probe: true=placeholder, false=ordinary file, null=unknown. */
  isPlaceholder?: (filePath: string) => Promise<boolean | null>;
  /** Coalesces identical watcher/scan notifications for the same path. */
  dedupWindowMs?: number;
  /** Delay before retrying a directory scan after an indeterminate placeholder probe. */
  placeholderRetryMs?: number;
  fsOps?: SyncRootWatcherFsOps;
}

/** Forward-slash normalized, no trailing separator. */
function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function parentOf(p: string): string {
  const n = norm(p);
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
}

/**
 * True when two paths' directories are the same or siblings. A move keeps the
 * basename, and fs.watch tells us nothing else, so this is the widest relation
 * that still covers a cross-directory rename without pairing unrelated trees.
 */
function dirsRelated(a: string, b: string): boolean {
  const pa = parentOf(a);
  const pb = parentOf(b);
  if (pa === pb) return true;
  return parentOf(pa) === parentOf(pb);
}

/**
 * Pairs the two halves of a move. Paths already seen are seeded; an arrival
 * whose basename and directory neighbourhood match a pending removal is
 * reported as a rename instead of create+delete.
 */
// F4: the known-paths set was seeded for every discovered file and only
// shrank on explicit rename/delete — temp PUT churn grew it without bound.
// FIFO cap: an evicted path only loses change-vs-create classification
// (a later arrival reads as create, never dropped), never rename pairing
// (that lives in _pendingRemovals, windowed by time).
export const RENAMER_KNOWN_MAX = 50000;

/**
 * Filesystem notifications can be delayed by Windows scheduling under load.
 * Keep both rename halves alive long enough to pair without leaking create+delete.
 */
const RENAME_PAIR_WINDOW_MS = 2000;
const ARRIVAL_HOLD_MS = RENAME_PAIR_WINDOW_MS;

// Keep lstat I/O concurrent without flooding the Windows filesystem thread pool.
const REPARSE_PROBE_CONCURRENCY = 16;

export class RenamePairer {
  private readonly _known = new Set<string>();
  // basename -> known paths, so a candidate lookup for an arrival is O(bucket)
  // instead of a scan over up to RENAMER_KNOWN_MAX entries.
  private readonly _knownByBase = new Map<string, Set<string>>();
  private readonly _pendingRemovals = new Map<string, number>();
  // Arrivals held back as possible rename targets: the removal half of a move
  // can be observed *after* the arrival (cross-directory moves under load).
  private readonly _heldArrivals = new Map<string, number>();
  private readonly _windowMs: number;
  private readonly _maxKnown: number;

  constructor(windowMs = RENAME_PAIR_WINDOW_MS, maxKnown = RENAMER_KNOWN_MAX) {
    this._windowMs = windowMs;
    this._maxKnown = Math.max(1, maxKnown);
  }

  private _addKnown(target: string): void {
    if (this._known.has(target)) { this._removeKnown(target); }
    this._known.add(target);
    const base = path.posix.basename(target);
    let bucket = this._knownByBase.get(base);
    if (!bucket) { bucket = new Set(); this._knownByBase.set(base, bucket); }
    bucket.add(target);
    while (this._known.size > this._maxKnown) {
      const oldest = this._known.values().next().value;
      if (oldest === undefined) break;
      this._removeKnown(oldest);
    }
  }

  private _removeKnown(target: string): void {
    if (!this._known.delete(target)) return;
    const base = path.posix.basename(target);
    const bucket = this._knownByBase.get(base);
    if (!bucket) return;
    bucket.delete(target);
    if (bucket.size === 0) this._knownByBase.delete(base);
  }

  /** Records paths that exist on disk, so later renames can be paired. */
  seed(paths: Iterable<string>): void {
    for (const p of paths) this._addKnown(norm(p));
  }

  /** True once this arrival has been claimed as a rename target. */
  pairArrival(arrival: string, now: number): string | null {
    return this.classifyArrival(arrival, now).from;
  }

  /**
   * Classifies an arrival: pairs it with a pending removal when possible and
   * reports whether the path was already known *before* this arrival (so a
   * genuine create is not mistaken for a change).
   */
  classifyArrival(arrival: string, now: number): { from: string | null; wasKnown: boolean } {
    const target = norm(arrival);
    const wasKnown = this._known.has(target);
    let best: { removed: string; at: number } | null = null;
    for (const [removed, at] of this._pendingRemovals) {
      if (now - at > this._windowMs) {
        this._pendingRemovals.delete(removed);
        continue;
      }
      if (path.posix.basename(removed) !== path.posix.basename(target)) continue;
      if (!dirsRelated(removed, target)) continue;
      // Prefer the most recent removal when several candidates match.
      if (!best || at > best.at) best = { removed, at };
    }
    if (best) {
      this._pendingRemovals.delete(best.removed);
      this._removeKnown(best.removed);
      this._addKnown(target);
      return { from: best.removed, wasKnown };
    }
    this._addKnown(target);
    return { from: null, wasKnown };
  }

  /**
   * True when a known path elsewhere in the neighbourhood shares the arrival's
   * basename — i.e. this arrival could be the target of a move whose removal
   * half has not been observed yet. Only then is it worth holding the create.
   */
  hasRenameCandidate(arrival: string): boolean {
    const target = norm(arrival);
    const bucket = this._knownByBase.get(path.posix.basename(target));
    if (!bucket) return false;
    for (const candidate of bucket) {
      if (candidate !== target && dirsRelated(candidate, target)) return true;
    }
    return false;
  }

  /** Discards unpaired halves when the owning watcher session stops. */
  clearPending(): void {
    this._pendingRemovals.clear();
    this._heldArrivals.clear();
  }

  /** Holds an unpaired create so a late removal can still claim it as a rename. */
  holdArrival(arrival: string, now: number): void {
    this._heldArrivals.set(norm(arrival), now);
  }

  /**
   * Claims a held arrival for its release timer. Returns false when a removal
   * already paired it into a rename, so no spurious create escapes.
   */
  releaseArrival(arrival: string): boolean {
    return this._heldArrivals.delete(norm(arrival));
  }

  isArrivalHeld(arrival: string): boolean {
    return this._heldArrivals.has(norm(arrival));
  }

  /**
   * Records a removal. If a held arrival with the same basename in a related
   * directory is still inside the window, the two halves are one rename: the
   * arrival is claimed and returned (the caller cancels its create and emits
   * the rename); otherwise the removal stays pending for a later arrival.
   */
  recordRemoval(removed: string, now: number): string | null {
    const source = norm(removed);
    this._removeKnown(source);
    let best: { arrival: string; at: number } | null = null;
    for (const [arrival, at] of this._heldArrivals) {
      if (now - at > this._windowMs) {
        this._heldArrivals.delete(arrival);
        continue;
      }
      if (arrival === source) continue;
      if (path.posix.basename(arrival) !== path.posix.basename(source)) continue;
      if (!dirsRelated(arrival, source)) continue;
      if (!best || at > best.at) best = { arrival, at };
    }
    if (best) {
      this._heldArrivals.delete(best.arrival);
      return best.arrival;
    }
    this._pendingRemovals.set(source, now);
    return null;
  }

  /**
   * Claims a pending removal for the delete timer. Returns false when the
   * removal was already paired into a rename, so no spurious delete escapes.
   */
  consumeRemoval(removed: string): boolean {
    return this._pendingRemovals.delete(norm(removed));
  }

  isRemovalPending(removed: string): boolean {
    return this._pendingRemovals.has(norm(removed));
  }

  isKnown(p: string): boolean {
    return this._known.has(norm(p));
  }

  forget(p: string): void {
    this._removeKnown(norm(p));
    this._heldArrivals.delete(norm(p));
  }
}

/** Watches the SyncRoot tree and emits normalized create/change/rename/delete. */
export class SyncRootWatcher {
  private readonly _opts: SyncRootWatcherOptions;
  private readonly _now: () => number;
  private readonly _fs: SyncRootWatcherFsOps;
  private readonly _recursive: boolean;
  private readonly _pairer = new RenamePairer();
  private readonly _watchers = new Map<string, fs.FSWatcher>();
  private readonly _depth = new Map<string, number>();
  private readonly _debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly _removalTimers = new Map<string, NodeJS.Timeout>();
  private readonly _arrivalTimers = new Map<string, NodeJS.Timeout>();
  private readonly _debounceMs: number;
  private readonly _arrivalDedupMs: number;
  private readonly _placeholderRetryMs: number;
  private readonly _recentFileEvents = new Map<string, { at: number; mtimeMs: number; size: number }>();
  private readonly _scanRetryTimers = new Map<string, NodeJS.Timeout>();
  private readonly _baselineSnapshot = new Set<string>();
  private _baselinePendingSession: number | null = null;
  private readonly _pendingBaselineEvents: Array<{ dir: string; name: string }> = [];
  private _started = false;
  private _sessionId = 0;
  private _activeReparseProbes = 0;
  private readonly _reparseProbeWaiters: Array<{
    sessionId: number;
    resolve: (acquired: boolean) => void;
  }> = [];

  constructor(opts: SyncRootWatcherOptions) {
    this._opts = opts;
    this._now = opts.now ?? (() => Date.now());
    this._fs = opts.fsOps ?? {
      watch: fs.watch.bind(fs),
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    };
    this._recursive = opts.recursive ?? (process.platform === 'win32');
    this._debounceMs = opts.debounceMs ?? 250;
    this._arrivalDedupMs = opts.dedupWindowMs ?? 1000;
    this._placeholderRetryMs = Math.max(1, opts.placeholderRetryMs ?? 1000);
  }

  start(): void {
    if (this._started) return;
    this._started = true;
    const sessionId = ++this._sessionId;
    const root = norm(this._opts.syncRootPath);
    if (this._recursive) {
      // Attach first, then snapshot asynchronously. Raw events are buffered
      // until the baseline is ready so bootstrap never blocks the main thread
      // and arrivals racing the scan are still classified as creates.
      this._baselinePendingSession = sessionId;
      this._watchRootRecursive(root, sessionId);
      void this._captureRecursiveBaseline(root, sessionId)
        .catch((error) => this._log('CfApi baseline recursivo falhou:', (error as Error).message))
        .finally(() => this._finishRecursiveBaseline(sessionId));
      return;
    }
    // Non-recursive mode keeps the pre-watch snapshot barrier.
    this._captureBaseline(root);
    // The initial tree is the placeholder mirror, not new local data: seed,
    // never emit. The traversal is async; per watched directory _watchDir does
    // exactly one sync readdir right after the watch attaches to snapshot the
    // baseline, so a file that arrives mid-scan is still classified as a create.
    void this._watchDir(root, 0, false, sessionId);
  }

  /**
   * ponytail: sync tree walk at startup blocks on very large mirrors; upgrade
   * path is an async snapshot plus a barrier before classification.
   */
  private _captureBaseline(root: string): void {
    this._baselineSnapshot.clear();
    this._captureBaselineDir(root, 0, this._opts.maxDepth ?? 32);
  }

  private _captureBaselineDir(dir: string, depth: number, maxDepth: number): void {
    if (depth > maxDepth) return;
    const read = this._fs.readdirSync;
    if (typeof read !== 'function') return;
    let entries: fs.Dirent[];
    try {
      entries = read(dir, { withFileTypes: true }) as fs.Dirent[];
    } catch {
      return;
    }
    for (const entry of entries) this._captureBaselineEntry(dir, entry, depth, maxDepth);
  }

  private _captureBaselineEntry(dir: string, entry: fs.Dirent, depth: number, maxDepth: number): void {
    const full = path.posix.join(dir, entry.name);
    const rel = this._rel(full);
    if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) return;
    if (entry.isSymbolicLink?.()) return;
    if (entry.isDirectory()) {
      this._captureBaselineDir(full, depth + 1, maxDepth);
      return;
    }
    this._baselineSnapshot.add(full);
    this._pairer.seed([full]);
  }

  private async _captureRecursiveBaseline(root: string, sessionId: number): Promise<void> {
    const maxDepth = this._opts.maxDepth ?? 32;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (!this._isSessionActive(sessionId) || depth > maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = await this._readDir(dir);
      } catch {
        return;
      }
      if (!this._isSessionActive(sessionId)) return;
      const reparsePoints = await this._probeReparsePoints(dir, entries, sessionId);
      for (let index = 0; index < entries.length; index++) {
        if (!this._isSessionActive(sessionId)) return;
        const entry = entries[index];
        if (reparsePoints[index]) continue;
        const full = path.posix.join(dir, entry.name);
        const rel = this._rel(full);
        if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) continue;
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else {
          this._baselineSnapshot.add(full);
          this._pairer.seed([full]);
        }
      }
    };
    await walk(root, 0);
  }

  private _finishRecursiveBaseline(sessionId: number): void {
    if (this._baselinePendingSession !== sessionId) return;
    this._baselinePendingSession = null;
    if (!this._isSessionActive(sessionId)) {
      this._pendingBaselineEvents.length = 0;
      this._baselineSnapshot.clear();
      return;
    }
    const events = this._pendingBaselineEvents.splice(0);
    const changedPaths = events.map(({ dir, name }) => norm(path.posix.join(dir, norm(name))));
    // Events observed during the async snapshot identify post-baseline paths.
    // Forget those paths and descendants of newly arrived directories before
    // replaying notifications, so they are classified as creates, not changes.
    for (const known of this._baselineSnapshot) {
      if (changedPaths.some((changed) => known === changed || known.startsWith(changed + '/'))) {
        this._pairer.forget(known);
      }
    }
    this._baselineSnapshot.clear();
    for (const event of events) this._onRaw(event.dir, event.name);
  }

  private _watchRootRecursive(root: string, sessionId: number): void {
    try {
      const watcher = this._fs.watch(root, { recursive: true, persistent: false }, (_evt, name) => {
        if (this._isSessionActive(sessionId)) this._onRaw(root, name);
      });
      this._watchers.set(root, watcher);
      this._depth.set(root, 0);
    } catch (e) {
      this._log('CfApi watch falhou:', root, (e as Error).message);
    }
  }

  stop(): void {
    this._started = false;
    this._sessionId++;
    for (const w of this._watchers.values()) w.close();
    this._watchers.clear();
    this._depth.clear();
    for (const t of this._debounceTimers.values()) clearTimeout(t);
    this._debounceTimers.clear();
    for (const t of this._removalTimers.values()) clearTimeout(t);
    this._removalTimers.clear();
    for (const t of this._arrivalTimers.values()) clearTimeout(t);
    this._arrivalTimers.clear();
    this._pairer.clearPending();
    this._baselineSnapshot.clear();
    this._baselinePendingSession = null;
    this._pendingBaselineEvents.length = 0;
    this._recentFileEvents.clear();
    // Waiters have not reserved a slot yet; wake them so stopped scans can drain.
    for (const waiter of this._reparseProbeWaiters.splice(0)) waiter.resolve(false);
    for (const t of this._scanRetryTimers.values()) clearTimeout(t);
    this._scanRetryTimers.clear();
  }

  private _isSessionActive(sessionId: number): boolean {
    return this._started && this._sessionId === sessionId;
  }

  get watching(): number {
    return this._watchers.size;
  }

  /** Cancels pending local watcher timers when a kernel callback already settled the path. */
  acknowledgeExternalEvent(kind: 'change' | 'rename' | 'delete', targetPath: string, fromPath?: string): void {
    const target = norm(targetPath);
    this._clearTimersFor(target);
    if (fromPath) this._clearTimersFor(norm(fromPath));
    if (kind === 'delete') {
      this._pairer.consumeRemoval(target);
      this._pairer.forget(target);
      return;
    }
    if (kind === 'rename' && fromPath) {
      const oldPath = norm(fromPath);
      this._pairer.consumeRemoval(oldPath);
      this._pairer.forget(oldPath);
    }
    this._pairer.seed([target]);
  }

  private _clearTimersFor(normalizedPath: string): void {
    const debounce = this._debounceTimers.get(normalizedPath);
    if (debounce) {
      clearTimeout(debounce);
      this._debounceTimers.delete(normalizedPath);
    }
    const removal = this._removalTimers.get(normalizedPath);
    if (removal) {
      clearTimeout(removal);
      this._removalTimers.delete(normalizedPath);
    }
    const arrival = this._arrivalTimers.get(normalizedPath);
    if (arrival) {
      clearTimeout(arrival);
      this._arrivalTimers.delete(normalizedPath);
      this._pairer.releaseArrival(normalizedPath);
    }
  }

  /**
   * Attaches a watcher to `dir`. When `emitExisting` is true (a directory that
   * appeared at runtime), files already inside it are emitted as creates —
   * otherwise anything written before the attach would be silently lost.
   */
  private async _watchDir(dir: string, depth: number, emitExisting: boolean, sessionId: number): Promise<void> {
    const maxDepth = this._opts.maxDepth ?? 32;
    if (!this._isSessionActive(sessionId) || depth > maxDepth || this._watchers.has(dir)) return;
    // The configured SyncRoot is the trust boundary; nested paths must be
    // revalidated immediately before attaching a watcher (TOCTOU after scan).
    if (depth > 0 && (await this._isReparsePoint(dir, undefined, sessionId) || !this._isSessionActive(sessionId))) return;
    let watcher: fs.FSWatcher;
    try {
      watcher = this._fs.watch(dir, { persistent: false }, (_evt, name) => {
        if (this._isSessionActive(sessionId)) this._onRaw(dir, name);
      });
    } catch (e) {
      this._log('CfApi watch falhou:', dir, (e as Error).message);
      return;
    }
    this._watchers.set(dir, watcher);
    this._depth.set(dir, depth);
    const baselined = !emitExisting && this._captureDirBaseline(dir);
    let entries: fs.Dirent[];
    try {
      entries = await this._readDir(dir);
    } catch {
      return;
    }
    if (!this._isSessionActive(sessionId)) return;
    const reparsePoints = await this._probeReparsePoints(dir, entries, sessionId);
    if (!this._isSessionActive(sessionId)) return;
    for (let index = 0; index < entries.length; index++) {
      if (!this._isSessionActive(sessionId)) return;
      const entry = entries[index];
      const full = path.posix.join(dir, entry.name);
      const rel = this._rel(full);
      if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) continue;
      if (reparsePoints[index]) continue;
      if (entry.isDirectory()) {
        const placeholder = await this._isPlaceholderPath(full);
        if (!this._isSessionActive(sessionId)) return;
        if (placeholder === null) { this._scheduleDirectoryRetry(dir, sessionId); continue; }
        if (placeholder) continue;
        await this._watchDir(full, depth + 1, emitExisting, sessionId);
        continue;
      }
      if (emitExisting) {
        const stat = await this._stat(full).catch(() => null);
        if (!this._isSessionActive(sessionId)) return;
        if (stat) await this._emitDiscoveredFile(full, stat, sessionId);
      }
      // The pre-watch baseline already seeded every entry that existed when the
      // watch attached. Skip seeding here so mid-scan arrivals stay unknown and
      // entries removed or forgotten during the scan are not resurrected.
      if (baselined) continue;
      // Only entries present in the pre-start snapshot are baseline; anything
      // newer (or with a pending raw event) must classify as create.
      if (!this._baselineSnapshot.has(full) || this._debounceTimers.has(full)) continue;
      this._pairer.seed([full]);
    }
  }

  /**
   * Snapshots the directory synchronously right after its watch attaches. The
   * baseline is captured in the same tick as the watch, before the async scan
   * can observe a racing arrival, so pre-existing files stay known while new
   * arrivals are not seeded as baseline. ponytail: one sync readdir per watched
   * directory at startup; upgrade path is an async baseline with a barrier.
   */
  private _captureDirBaseline(dir: string): boolean {
    const read = this._fs.readdirSync;
    if (typeof read !== 'function') return false;
    let entries: fs.Dirent[];
    try {
      entries = read(dir, { withFileTypes: true }) as fs.Dirent[];
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (entry.isSymbolicLink?.()) continue;
      const full = path.posix.join(dir, entry.name);
      const rel = this._rel(full);
      if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) continue;
      this._pairer.seed([full]);
    }
    return true;
  }

  private _readDir(dir: string): Promise<fs.Dirent[]> {
    const read = this._fs.readdir ?? fs.promises.readdir.bind(fs.promises);
    return read(dir, { withFileTypes: true }) as Promise<fs.Dirent[]>;
  }

  private _stat(target: string): Promise<fs.Stats> {
    const stat = this._fs.stat ?? fs.promises.stat.bind(fs.promises);
    return stat(target);
  }

  private async _statClassify(
    target: string,
  ): Promise<{ status: 'exists'; stat: fs.Stats } | { status: 'missing' } | { status: 'error'; error: unknown }> {
    try {
      return { status: 'exists', stat: await this._stat(target) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'error', error };
    }
  }

  private async _isPlaceholderPath(full: string): Promise<boolean | null> {
    if (!this._opts.isPlaceholder) return null;
    try {
      return await this._opts.isPlaceholder(full);
    } catch {
      return null;
    }
  }

  private _scheduleDirectoryRetry(dir: string, sessionId: number): void {
    if (!this._isSessionActive(sessionId) || this._scanRetryTimers.has(dir)) return;
    const relative = path.posix.relative(norm(this._opts.syncRootPath), dir);
    const depth = relative ? relative.split('/').filter(Boolean).length : 0;
    const timer = setTimeout(() => {
      if (this._scanRetryTimers.get(dir) !== timer) return;
      this._scanRetryTimers.delete(dir);
      if (this._isSessionActive(sessionId)) void this._scanNewDirectory(dir, depth, sessionId);
    }, this._placeholderRetryMs);
    this._scanRetryTimers.set(dir, timer);
    if (typeof timer.unref === 'function') timer.unref();
  }

  private async _acquireReparseProbeSlot(sessionId: number): Promise<boolean> {
    if (!this._isSessionActive(sessionId)) return false;
    if (this._activeReparseProbes < REPARSE_PROBE_CONCURRENCY && this._reparseProbeWaiters.length === 0) {
      this._activeReparseProbes++;
      return true;
    }

    const acquired = await new Promise<boolean>((resolve) => {
      this._reparseProbeWaiters.push({ sessionId, resolve });
    });
    // A stop can race with a granted waiter before its continuation resumes.
    // Return the reserved slot instead of leaking capacity in that case.
    if (!acquired) return false;
    if (!this._isSessionActive(sessionId)) {
      this._releaseReparseProbeSlot();
      return false;
    }
    return true;
  }

  private _releaseReparseProbeSlot(): void {
    while (this._reparseProbeWaiters.length > 0) {
      const next = this._reparseProbeWaiters.shift()!;
      if (!this._isSessionActive(next.sessionId)) {
        next.resolve(false);
        continue;
      }
      // Transfer the existing reservation directly. The active count remains
      // unchanged, so a fresh caller cannot steal the slot during handoff.
      next.resolve(true);
      return;
    }
    this._activeReparseProbes--;
  }

  private async _probeReparsePoints(dir: string, entries: fs.Dirent[], sessionId: number): Promise<boolean[]> {
    const reparsePoints = new Array<boolean>(entries.length).fill(false);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (this._isSessionActive(sessionId)) {
        const index = nextIndex++;
        if (index >= entries.length) return;
        const entry = entries[index];
        const full = path.posix.join(dir, entry.name);
        const rel = this._rel(full);
        if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) continue;
        reparsePoints[index] = await this._isReparsePoint(full, entry, sessionId);
      }
    };
    const workerCount = Math.min(REPARSE_PROBE_CONCURRENCY, entries.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return reparsePoints;
  }

  private async _isReparsePoint(full: string, entry: fs.Dirent | undefined, sessionId: number): Promise<boolean> {
    if (entry?.isSymbolicLink?.()) return true;
    if (!(await this._acquireReparseProbeSlot(sessionId))) return true;
    try {
      // Dirent describes the result of readdir, not the current path. The entry
      // can be replaced before stat/scan, so every non-symlink Dirent needs lstat.
      const lstat = this._fs.lstat ?? fs.promises.lstat.bind(fs.promises);
      return (await lstat(full)).isSymbolicLink();
    } catch {
      // An unreadable reparse-point probe is not proof that recursion is safe.
      // Fail closed to avoid following junctions or other redirections outside the SyncRoot.
      return true;
    } finally {
      this._releaseReparseProbeSlot();
    }
  }

  /** Scans a newly arrived directory asynchronously; never turns it into a MOVE. */
  private async _scanNewDirectory(dir: string, depth: number, sessionId: number): Promise<void> {
    const maxDepth = this._opts.maxDepth ?? 32;
    if (!this._isSessionActive(sessionId)) return;
    // A newly created directory can itself be a junction/symlink. stat()
    // follows it, so inspect the directory entry before traversing its contents.
    if (await this._isReparsePoint(dir, undefined, sessionId) || !this._isSessionActive(sessionId)) return;
    if (depth > maxDepth) {
      this._log('CfApi scan ignorado: profundidade máxima excedida:', dir);
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await this._readDir(dir);
    } catch (e) {
      this._log('CfApi scan de diretório falhou:', dir, (e as Error).message);
      return;
    }
    if (!this._isSessionActive(sessionId)) return;
    const reparsePoints = await this._probeReparsePoints(dir, entries, sessionId);
    if (!this._isSessionActive(sessionId)) return;
    for (let index = 0; index < entries.length; index++) {
      if (!this._isSessionActive(sessionId)) return;
      const entry = entries[index];
      const full = path.posix.join(dir, entry.name);
      const rel = this._rel(full);
      if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) continue;
      if (reparsePoints[index]) continue;
      if (entry.isDirectory()) {
        const placeholder = await this._isPlaceholderPath(full);
        if (!this._isSessionActive(sessionId)) return;
        if (placeholder === null) { this._scheduleDirectoryRetry(dir, sessionId); continue; }
        if (placeholder) continue;
        await this._scanNewDirectory(full, depth + 1, sessionId);
        continue;
      }
      const stat = await this._stat(full).catch(() => null);
      if (!this._isSessionActive(sessionId)) return;
      if (!stat) continue;
      await this._emitDiscoveredFile(full, stat, sessionId);
    }
  }

  private async _emitDiscoveredFile(full: string, stat: fs.Stats, sessionId: number): Promise<void> {
    const placeholder = await this._isPlaceholderPath(full);
    if (!this._isSessionActive(sessionId)) return;
    if (placeholder === true) {
      this._pairer.seed([full]);
      return;
    }
    if (placeholder === null) {
      this._scheduleDirectoryRetry(parentOf(full), sessionId);
      return;
    }
    const wasKnown = this._pairer.isKnown(full);
    this._pairer.seed([full]);
    this._emitFileEvent(full, stat, wasKnown ? 'change' : 'create');
  }

  private _emitFileEvent(full: string, stat: fs.Stats, kind: 'create' | 'change'): void {
    const now = this._now();
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    const prior = this._recentFileEvents.get(key);
    if (prior && now - prior.at < this._arrivalDedupMs
      && prior.mtimeMs === stat.mtimeMs && prior.size === stat.size) return;
    this._recentFileEvents.set(key, { at: now, mtimeMs: stat.mtimeMs, size: stat.size });
    for (const [seenPath, seen] of this._recentFileEvents) {
      if (now - seen.at > this._arrivalDedupMs * 2) this._recentFileEvents.delete(seenPath);
    }
    this._emit({ kind, path: full, isPlaceholder: false, at: now });
  }

  private _rel(full: string): string {
    return path.posix.relative(norm(this._opts.syncRootPath), full);
  }

  private _onRaw(dir: string, name: string | null): void {
    if (!this._started || !name) return;
    if (this._baselinePendingSession === this._sessionId) {
      const full = norm(path.posix.join(dir, norm(String(name))));
      const rel = this._rel(full);
      if (!isExcludedPath(rel) && !this._opts.suppressed?.isSuppressed(rel)) {
        this._pendingBaselineEvents.push({ dir, name: String(name) });
      }
      return;
    }
    const sessionId = this._sessionId;
    const full = norm(path.posix.join(dir, norm(String(name))));
    const rel = this._rel(full);
    if (isExcludedPath(rel) || this._opts.suppressed?.isSuppressed(rel)) return;
    const existing = this._debounceTimers.get(full);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      if (this._debounceTimers.get(full) !== timer) return;
      this._debounceTimers.delete(full);
      if (this._isSessionActive(sessionId)) void this._classify(full, sessionId);
    }, this._debounceMs);
    this._debounceTimers.set(full, timer);
  }

  private async _classify(full: string, sessionId: number): Promise<void> {
    const now = this._now();
    const statResult = await this._statClassify(full);
    if (!this._isSessionActive(sessionId)) return;
    if (statResult.status === 'error') {
      const err = statResult.error as NodeJS.ErrnoException;
      this._log('[WARN] CfApi watch: stat falhou (não é ENOENT), delete suprimido:', full, err?.code || '-', err?.message || String(statResult.error));
      return;
    }
    const stat = statResult.status === 'exists' ? statResult.stat : null;
    if (stat && (await this._isReparsePoint(full, undefined, sessionId) || !this._isSessionActive(sessionId))) return;

    if (!stat) {
      if (!this._pairer.isKnown(full)) {
        this._log('[WARN] CfApi watch: delete suprimido (caminho não conhecido):', full);
        return;
      }
      // Symmetric pairing: the arrival half of this move may already be held.
      const arrival = this._pairer.recordRemoval(full, now);
      if (arrival) {
        this._claimHeldArrival(arrival, full);
        return;
      }
      this._later(full, sessionId);
      return;
    }

    if (stat.isDirectory()) {
      // stat() follows directory links. Never attach a watcher or recurse
      // until the directory entry itself has been verified as non-reparse.
      if (await this._isReparsePoint(full, undefined, sessionId) || !this._isSessionActive(sessionId)) return;
      if (this._recursive) {
        // fs.watch(recursive) may report only the new directory, not its already
        // populated descendants. Walk it asynchronously; discoveries are creates,
        // never speculative MOVE operations.
        const rootDepth = this._depth.get(norm(this._opts.syncRootPath)) ?? 0;
        await this._scanNewDirectory(full, full.split('/').filter(Boolean).length - norm(this._opts.syncRootPath).split('/').filter(Boolean).length + rootDepth, sessionId);
        return;
      }
      // Attach immediately; the async scan emits files already present in the tree.
      const parentDepth = this._depth.get(parentOf(full)) ?? 0;
      await this._watchDir(full, parentDepth + 1, true, sessionId);
      return;
    }

    const placeholder = await this._isPlaceholderPath(full);
    if (!this._isSessionActive(sessionId)) return;
    if (placeholder === true) {
      this._pairer.seed([full]);
      return;
    }
    if (placeholder === null) {
      this._scheduleDirectoryRetry(parentOf(full), sessionId);
      return;
    }

    const { from, wasKnown } = this._pairer.classifyArrival(full, this._now());
    if (from) {
      // Paired into a rename: cancel the pending delete for the old path.
      const pending = this._removalTimers.get(from);
      if (pending) { clearTimeout(pending); this._removalTimers.delete(from); }
      this._pairer.consumeRemoval(from);
      this._emit({ kind: 'rename', path: full, fromPath: from, isPlaceholder: false, at: this._now() });
      return;
    }
    // A create whose removal half may simply not have been observed yet (the
    // watcher can see the arrival in dirB before the removal in dirA, or the
    // removal beyond the pairing window under load): hold it briefly so the
    // late removal can still turn it into a rename instead of create+delete.
    if (!wasKnown && this._pairer.hasRenameCandidate(full)) {
      this._holdCreate(full, stat, sessionId);
      return;
    }
    this._emitFileEvent(full, stat, wasKnown ? 'change' : 'create');
  }

  private _holdCreate(full: string, stat: fs.Stats, sessionId: number): void {
    if (this._pairer.isArrivalHeld(full)) return; // already held; release re-stats
    this._pairer.holdArrival(full, this._now());
    const timer = setTimeout(() => {
      if (this._arrivalTimers.get(full) !== timer) return;
      this._arrivalTimers.delete(full);
      if (this._isSessionActive(sessionId)) void this._releaseHeldCreate(full, stat, sessionId);
    }, ARRIVAL_HOLD_MS);
    this._arrivalTimers.set(full, timer);
  }

  private async _releaseHeldCreate(full: string, heldStat: fs.Stats, sessionId: number): Promise<void> {
    // A removal may have claimed this arrival while the timer was pending.
    if (!this._pairer.releaseArrival(full)) return;
    const fresh = await this._stat(full).catch(() => heldStat);
    if (!this._isSessionActive(sessionId)) return;
    this._emitFileEvent(full, fresh, 'create');
  }

  /** The removal half of a move arrived after the held arrival: emit the rename. */
  private _claimHeldArrival(arrival: string, from: string): void {
    const timer = this._arrivalTimers.get(arrival);
    if (timer) { clearTimeout(timer); this._arrivalTimers.delete(arrival); }
    this._emit({ kind: 'rename', path: arrival, fromPath: from, isPlaceholder: false, at: this._now() });
  }

  /** Declares an unmatched removal a delete only if it is still unpaired. */
  private _later(full: string, sessionId: number): void {
    const existing = this._removalTimers.get(full);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      if (this._removalTimers.get(full) !== timer) return;
      this._removalTimers.delete(full);
      // A rename may have consumed the removal while this timer was pending.
      if (!this._isSessionActive(sessionId) || !this._pairer.consumeRemoval(full)) return;
      this._emit({ kind: 'delete', path: full, isPlaceholder: false, at: this._now() });
    }, RENAME_PAIR_WINDOW_MS);
    this._removalTimers.set(full, timer);
  }

  private _emit(event: LocalEvent): void {
    try {
      this._opts.onEvent(event);
    } catch (e) {
      this._log('CfApi onEvent falhou:', (e as Error).message);
    }
  }

  private _log(...args: unknown[]): void {
    this._opts.log?.(...args);
  }
}
