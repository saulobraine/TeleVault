'use strict';
// Virtual drive index: maps normalized folder/file paths to Telegram message parts.
// Integrated design (Legado PR #59 seam + Quill async pump, per
// Contrato-IndexStore-Quill-p-Ember): _fs/_lockTimeoutMs injectable seam and
// lock+merge inside the single async pump; changed() is the ONLY dirty path
// (rev++ + 500ms timer + coalesced notify).

import fs = require('fs');
import path = require('path');
import { randomUUID } from 'node:crypto';
import { keyOf, normalizePath, parentOf } from './paths';
import { applyIndexJson, serializeIndex } from './serialization';
import {
  assertNotSelfDescendant,
  collectPartTags,
  collectSubtree,
  relocateSubtree,
  removeSubtree,
  requireParentDir,
  resetTree,
  upsertFileNode,
} from './tree-ops';
import type { IndexJson, IndexMeta, IndexNode, IndexPart, IndexStats } from './types';

export type { IndexJson, IndexMeta, IndexNode, IndexPart, IndexStats };

/** Minimal fs surface load/write need; inject an in-memory fake in tests (legacy seam). */
export interface IndexStoreFs {
  mkdirSync(dirPath: string, options?: { readonly recursive?: boolean }): void;
  readFileSync(filePath: string, encoding: 'utf8'): string;
  writeFileSync(filePath: string, data: string): void;
  writeFileExclusiveSync(filePath: string, data: string): void;
  renameSync(fromPath: string, toPath: string): void;
  unlinkSync(filePath: string): void;
  readdirSync?: (dirPath: string) => string[];
  statSync?: (filePath: string) => { readonly mtimeMs: number };
  mkdir?: (dirPath: string, options?: { readonly recursive?: boolean }) => Promise<void>;
  readFile?: (filePath: string, encoding: 'utf8') => Promise<string>;
  writeFile?: (filePath: string, data: string) => Promise<void>;
  writeFileExclusive?: (filePath: string, data: string) => Promise<void>;
  rename?: (fromPath: string, toPath: string) => Promise<void>;
  unlink?: (filePath: string) => Promise<void>;
}

export interface IndexStoreDeps {
  readonly fs?: IndexStoreFs;
  readonly lockTimeoutMs?: number;
  readonly lockRetryIntervalMs?: number;
  readonly lockStaleMs?: number;
  readonly now?: () => number;
  readonly waitForLockRetry?: (milliseconds: number) => void;
  /** P2(2): telemetry sink for lock-busy retries (timer reschedule + ceiling). */
  readonly onLockRetry?: (info: { attempt: number; error: unknown }) => void;
  /** P2(2): max timer-driven lock-busy reschedules before the error is
   * surfaced on the next flushSave()/saveNow() instead of looping forever. */
  readonly maxLockRetries?: number;
}

/** Named telemetry event kinds emitted by the index lock retry paths. */
export type IndexLockRetryEvent =
  | { readonly kind: 'timer-retry'; readonly attempt: number }
  | { readonly kind: 'timer-ceiling'; readonly attempt: number; readonly error: unknown };

// Absolute ceiling for the 500ms save debounce (§17): continuous changed()
// (part conclusions during a long batch) re-arms the debounce forever, so
// nothing persists until the batch drains. The first pending changed() arms
// the ceiling; the debounce still wins for short bursts.
const SAVE_DEBOUNCE_MS = 500;
const SAVE_CEILING_MS = 1000;

export class IndexLockBusyError extends Error {
  readonly code = 'index-lock-busy';
  constructor() {
    super('index-lock-busy');
    this.name = 'IndexLockBusyError';
  }
}

// 100ms caused direct saveNow() callers (CLI / multi-process writers) to hit
// index-lock-busy under Windows NTFS/AV contention; sleepAsync keeps the loop
// alive during the wait while staying well below DEFAULT_LOCK_STALE_MS (30s).
const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_LOCK_RETRY_INTERVAL_MS = 25;
const DEFAULT_LOCK_STALE_MS = 30000;
/** P2(2): timer-driven lock-busy reschedules stop after this many attempts;
 * the last IndexLockBusyError is then surfaced via _saveError/flushSave. */
const DEFAULT_MAX_LOCK_RETRIES = 20;

const nodeIndexStoreFs: IndexStoreFs = {
  mkdirSync: (dirPath, options) => { fs.mkdirSync(dirPath, options); },
  readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding),
  writeFileSync: (filePath, data) => { fs.writeFileSync(filePath, data); },
  writeFileExclusiveSync: (filePath, data) => { fs.writeFileSync(filePath, data, { flag: 'wx' }); },
  renameSync: (fromPath, toPath) => { fs.renameSync(fromPath, toPath); },
  unlinkSync: (filePath) => { fs.unlinkSync(filePath); },
  readdirSync: (dirPath) => fs.readdirSync(dirPath),
  statSync: (filePath) => fs.statSync(filePath),
  mkdir: async (dirPath, options) => { await fs.promises.mkdir(dirPath, options); },
  readFile: (filePath, encoding) => fs.promises.readFile(filePath, encoding),
  writeFile: (filePath, data) => fs.promises.writeFile(filePath, data),
  writeFileExclusive: (filePath, data) => fs.promises.writeFile(filePath, data, { flag: 'wx' }),
  rename: (fromPath, toPath) => fs.promises.rename(fromPath, toPath),
  unlink: (filePath) => fs.promises.unlink(filePath),
};

function sleepSync(milliseconds: number): void {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) { /* spin-wait for lock retry (legacy seam; see P2 note) */ }
}

/**
 * P2(1): async lock-retry wait (setTimeout) used by the pump so contention
 * no longer spins the event loop. Measured on the pre-fix build: a 250ms
 * external hold with timeout=100 blocked the loop for the full spin
 * (0 probe ticks in 2s at timeout=2000). The sync seam remains available
 * via deps.waitForLockRetry for deterministic fake-clock tests; production
 * defaults to this non-blocking wait.
 */
function sleepAsync(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
}

function cloneIndexJson(value: IndexJson): IndexJson {
  return JSON.parse(JSON.stringify(value)) as IndexJson;
}

function nodeFingerprint(node: IndexNode): string {
  return JSON.stringify(node);
}

function mergeIndexMeta(baseJson: IndexJson, memoryJson: IndexJson, diskJson: IndexJson): IndexMeta {
  const mergedMeta: IndexMeta = { ...(diskJson.meta || {}) };
  const baseMeta = baseJson.meta || {};
  for (const [metaKey, metaValue] of Object.entries(memoryJson.meta || {})) {
    if (JSON.stringify(baseMeta[metaKey]) !== JSON.stringify(metaValue)) {
      mergedMeta[metaKey] = metaValue;
    }
  }
  return mergedMeta;
}

function mergeIndexJsons(baseJson: IndexJson, memoryJson: IndexJson, diskJson: IndexJson): IndexJson {
  const baseByPath = new Map((baseJson.nodes || []).map((node) => [keyOf(node.path), node]));
  const memoryByPath = new Map((memoryJson.nodes || []).map((node) => [keyOf(node.path), node]));
  const mergedByPath = new Map((diskJson.nodes || []).map((node) => [keyOf(node.path), node]));
  for (const [nodeKey, memoryNode] of memoryByPath) {
    const baseNode = baseByPath.get(nodeKey);
    if (!baseNode || nodeFingerprint(baseNode) !== nodeFingerprint(memoryNode)) {
      mergedByPath.set(nodeKey, memoryNode);
    }
  }
  for (const [nodeKey, baseNode] of baseByPath) {
    if (memoryByPath.has(nodeKey)) continue;
    const diskNode = mergedByPath.get(nodeKey);
    if (diskNode && nodeFingerprint(diskNode) === nodeFingerprint(baseNode)) mergedByPath.delete(nodeKey);
  }
  return {
    ...diskJson,
    rev: Math.max(memoryJson.rev || 0, diskJson.rev || 0),
    nodes: [...mergedByPath.values()],
    meta: mergeIndexMeta(baseJson, memoryJson, diskJson),
  };
}

export class IndexStore {
  // §12 privatization: storage is private; external callers use the minimal
  // accessors (allNodes/nodeEntries/childKeys/getNode/revision/liveMeta/
  // filePath). liveMeta() is the ONE deliberate live handle: coordinator,
  // vault and folder sync mutate meta subtrees in place, then changed().
  private _file: string;
  private _nodes: Map<string, IndexNode>;
  private _children: Map<string, Set<string>>;
  private _rev: number;
  private _meta: IndexMeta;
  private onChange: (() => void) | null;
  private _notifyPending: boolean;
  private _writePromise: Promise<void> | null;
  private _payloadCache: { sig: string; json: string } | null;
  private _lastWrittenSig: string | null;
  private _saveError: unknown;
  private _saveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly _fs: IndexStoreFs;
  private readonly _lockTimeoutMs: number;
  private readonly _lockRetryIntervalMs: number;
  private readonly _lockStaleMs: number;
  private readonly _now: () => number;
  private readonly _waitForLockRetry: ((milliseconds: number) => void) | null;
  private readonly _onLockRetry: ((info: { attempt: number; error: unknown }) => void) | null;
  private readonly _maxLockRetries: number;
  private _timerLockRetries = 0;
  private _baseJson: IndexJson = { nodes: [], meta: {} };
  private _isLoaded = false;

  constructor(file: string, deps?: IndexStoreDeps) {
    this._file = file;
    this._fs = deps?.fs ?? nodeIndexStoreFs;
    this._lockTimeoutMs = deps?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this._lockRetryIntervalMs = deps?.lockRetryIntervalMs ?? DEFAULT_LOCK_RETRY_INTERVAL_MS;
    this._lockStaleMs = deps?.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this._now = deps?.now ?? Date.now;
    // P2(1): injected sync wait wins (fake-clock tests); otherwise the pump
    // awaits sleepAsync instead of spinning. Null marks the async default.
    this._waitForLockRetry = deps?.waitForLockRetry ?? null;
    this._onLockRetry = deps?.onLockRetry ?? null;
    this._maxLockRetries = Math.max(0, Math.floor(deps?.maxLockRetries ?? DEFAULT_MAX_LOCK_RETRIES));
    this._nodes = new Map();
    this._children = new Map();
    this._rev = 0;
    this._meta = {};
    this.onChange = null;
    this._saveTimer = undefined;
    this._notifyPending = false;
    this._writePromise = null;
    this._payloadCache = null;
    this._lastWrittenSig = null;
    this._saveError = null;
    this._reset();
  }

  _reset(): void {
    resetTree(this);
    this._meta = {};
  }

  getNode(key: string): IndexNode | undefined {
    return this._nodes.get(key);
  }

  hasNode(key: string): boolean {
    return this._nodes.has(key);
  }

  setNode(key: string, node: IndexNode): void {
    this._nodes.set(key, node);
  }

  deleteNode(key: string): void {
    this._nodes.delete(key);
    this._children.delete(key);
  }

  childKeys(key: string): string[] | undefined {
    const set = this._children.get(key);
    return set ? [...set] : undefined;
  }

  addChildKey(dirKey: string, key: string): void {
    this._children.get(dirKey)?.add(key);
  }

  removeChildKey(dirKey: string, key: string): void {
    this._children.get(dirKey)?.delete(key);
  }

  clearTree(): void {
    this._nodes.clear();
    this._children.clear();
    const now = Date.now();
    this._nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this._children.set('/', new Set());
  }

  allNodes(): IndexNode[] {
    return [...this._nodes.values()];
  }

  /** Live [key, node] pairs (vault rewrap mutates node.wrappedKey in place). */
  nodeEntries(): IterableIterator<[string, IndexNode]> {
    return this._nodes.entries();
  }

  revision(): number {
    return this._rev;
  }

  /** Disk path backing this store (tests/callers reopening the same file). */
  filePath(): string {
    return this._file;
  }

  /**
   * Live meta handle — the ONE deliberate exception to encapsulation:
   * sync/vault/folder code mutates meta.sync/pastas/vault subtrees in place
   * and then calls changed(). Use metaSnapshot() for read-only copies.
   */
  liveMeta(): IndexMeta {
    return this._meta;
  }

  metaSnapshot(): IndexMeta {
    // P2: clone profundo — mutadores reais alteram nested in-place
    // (index-sync-coordinator meta.sync.chats/pastas/ultimo, vault-manager
    // meta.vault) e nao podem vazar para quem recebeu o snapshot via toJSON().
    return JSON.parse(JSON.stringify(this._meta)) as IndexMeta;
  }

  replaceAll(rev: number, meta: IndexMeta): void {
    this._rev = rev;
    this._meta = meta;
  }

  /** True after a successful local load(). */
  isLoaded(): boolean {
    return this._isLoaded;
  }

  /** Removes stale `<index>.tmp-<pid>-*` files whose PID is dead or mtime > 10 min. */
  sweepOrphanTmpFiles(maxAgeMs = 10 * 60_000): number {
    if (!this._fs.readdirSync) return 0;
    const dir = path.dirname(this._file);
    const prefix = `${path.basename(this._file)}.tmp-`;
    let entries: string[];
    try {
      entries = this._fs.readdirSync(dir);
    } catch {
      return 0;
    }
    const now = this._now();
    let removed = 0;
    for (const name of entries) {
      if (!name.startsWith(prefix)) continue;
      const fullPath = path.join(dir, name);
      if (!this._isOrphanTmpFile(fullPath, name.slice(prefix.length), now, maxAgeMs)) continue;
      try {
        this._fs.unlinkSync(fullPath);
        removed++;
      } catch {
        // Best-effort cleanup; never fail load().
      }
    }
    return removed;
  }

  private _isOrphanTmpFile(fullPath: string, suffix: string, now: number, maxAgeMs: number): boolean {
    if (!this._fs.statSync) return false;
    try {
      const stat = this._fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) return true;
    } catch {
      return false;
    }
    const pidMatch = /^(\d+)-/.exec(suffix);
    if (!pidMatch) return false;
    const pid = Number(pidMatch[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ESRCH';
    }
  }

  load(
    onTiming?: (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number) => void,
    options?: { forceReload?: boolean },
  ): boolean {
    if (this._isLoaded && !options?.forceReload) {
      return true;
    }
    this.sweepOrphanTmpFiles();
    const timing = (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number): void => {
      try { onTiming?.(stage, event, elapsedMs); } catch { /* diagnostics must not affect index loading */ }
    };
    let data: IndexJson;
    let startedAt = process.hrtime.bigint();
    timing('index-file-read-parse', 'start', 0);
    try {
      data = JSON.parse(this._fs.readFileSync(this._file, 'utf8')) as IndexJson;
      timing('index-file-read-parse', 'end', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
    } catch {
      timing('index-file-read-parse', 'error', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return false;
    }

    startedAt = process.hrtime.bigint();
    timing('index-reconstruction', 'start', 0);
    try {
      this._applyDiskDocument(data);
      this._isLoaded = true;
      timing('index-reconstruction', 'end', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return true;
    } catch {
      timing('index-reconstruction', 'error', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return false;
    }
  }

  // A1: fromJSON replaces the in-memory tree with an externally produced
  // document (remote index, merge result, vault import). It must NOT
  // redefine the 3-way merge base: _baseJson means "the state last known to
  // be on disk" (see _reloadAndMergeDiskState). Pointing the base at the
  // applied doc made merge(base, memory=base, disk) collapse back to disk,
  // silently discarding every applied node on the next save.
  fromJSON(data: IndexJson): void {
    applyIndexJson(this, data);
  }

  /** Loading the file IS the disk state: it becomes the 3-way merge base. */
  private _applyDiskDocument(data: IndexJson): void {
    applyIndexJson(this, data);
    this._baseJson = cloneIndexJson(data);
  }

  /**
   * Restore an in-memory snapshot while rebasing the next save against the
   * exact disk version observed before rollback. This prevents the normal
   * three-way save pump from re-importing the rejected disk payload.
   */
  restoreFromJSON(data: IndexJson, diskBase: IndexJson): void {
    applyIndexJson(this, data);
    this._baseJson = cloneIndexJson(diskBase);
  }

  toJSON(): IndexJson {
    return serializeIndex(this);
  }

  _insert(node: IndexNode): void {
    const k = keyOf(node.path);
    // Parent key derived from the normalized key by substring. ponytail:
    // parentPath (a second full normalizePath) is only needed on the
    // mkdirp fallback — computing it per node made deep-chain inserts
    // O(depth^2) in normalizePath cost (20k chain ~22s; parent exists in
    // every bulk load/copy/move path, so the fast path stays O(len(path))).
    const parentIdx = k.lastIndexOf('/');
    const pk = parentIdx <= 0 ? '/' : k.slice(0, parentIdx);
    if (!this._nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this._nodes.set(k, node);
    this._children.get(pk)!.add(k);
    if (node.type === 'dir' && !this._children.has(k)) this._children.set(k, new Set());
  }

  // SINGLE dirty path (contract): rev++ + 500ms coalesced save timer +
  // coalesced notify. The timer fire goes through the pump; a lock-busy
  // there is retried by rescheduling (legacy _scheduleSave semantics),
  // other pump errors surface via flushSave/saveNow, never swallowed.
  changed(): void {
    this._rev++;
    this._scheduleSave();
    this._scheduleNotify();
  }

  private _savePendingSince: number | null = null;

  private _scheduleSave(): void {
    const now = Date.now();
    if (this._savePendingSince === null) this._savePendingSince = now;
    const delay = Math.min(SAVE_DEBOUNCE_MS, Math.max(0, this._savePendingSince + SAVE_CEILING_MS - now));
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._savePendingSince = null;
      this.saveNow().catch((error: unknown) => {
        // P2(2): bounded, telemetered retry — never an infinite silent loop.
        // Each busy reschedule is reported via onLockRetry; at the ceiling
        // the error is parked in _saveError so the next flushSave()/
        // saveNow() surfaces it by name instead of retrying forever.
        if (error instanceof IndexLockBusyError) {
          this._timerLockRetries++;
          this._onLockRetry?.({ attempt: this._timerLockRetries, error });
          if (this._timerLockRetries > this._maxLockRetries) {
            this._saveError = error;
            this._timerLockRetries = 0;
            return;
          }
          this._scheduleSave();
        }
      });
    }, delay);
  }

  setOnChange(cb: (() => void) | null): void {
    this.onChange = cb;
  }

  emitChange(): void {
    if (this.onChange) this.onChange();
  }

  private _scheduleNotify(): void {
    if (this._notifyPending) return;
    this._notifyPending = true;
    queueMicrotask(() => {
      this._notifyPending = false;
      this.onChange?.();
    });
  }

  saveNow(): Promise<void> {
    clearTimeout(this._saveTimer);
    this._savePendingSince = null;
    this._timerLockRetries = 0;
    if (this._saveError) {
      const err = this._saveError;
      this._saveError = null;
      // Parked ceiling/busy errors from the TIMER path must stay parked:
      // re-kicking the pump here would retry immediately and can throw
      // busy again as an unhandled rejection detached from any awaiter.
      // Only an explicit flushSave() (or a fresh changed() rev bump with a
      // new signature) re-enters the pump; saveNow just surfaces the name.
      const rejected = Promise.reject(err);
      rejected.catch(() => {});
      return rejected;
    }
    if (this._signature() === this._lastWrittenSig && !this._writePromise) return Promise.resolve();
    const run = this._kickPump();
    // Seam tests/callers that fire-and-forget saveNow() must not see an
    // unhandled rejection when the lock is busy; awaiters still observe it
    // via flushSave()/_saveError (named, never swallowed silently).
    run.catch(() => {});
    return run;
  }

  flushSave(): Promise<void> {
    const run = this._flushSave();
    run.catch(() => {});
    return run;
  }

  private async _flushSave(): Promise<void> {
    if (this._writePromise) {
      try {
        await this._writePromise;
      } catch {
        // The pump error is rethrown below via _saveError (single source).
      }
    }
    if (this._saveError) {
      const err = this._saveError;
      this._saveError = null;
      throw err;
    }
  }

  private _kickPump(): Promise<void> {
    if (this._writePromise) return this._writePromise;
    const pump = (async (): Promise<void> => {
      await Promise.resolve();
      try {
        for (;;) {
          const snapshot = this._payloadSnapshot();
          if (snapshot.sig === this._lastWrittenSig) break;
          const writtenSig = await this._writePayload(snapshot.json);
          // _writePayload already advanced _lastWrittenSig to the merged
          // doc it actually persisted; only fall back to the pre-write
          // snapshot sig when it did not move (no merge happened).
          // Perf15: reuse writtenSig instead of re-stringifying the whole
          // document via _signature() (~15ms @20k) per pump iteration.
          if (this._lastWrittenSig === null || writtenSig !== this._lastWrittenSig) {
            this._lastWrittenSig = snapshot.sig;
          }
        }
        this._saveError = null;
      } catch (err) {
        this._saveError = err;
        // Re-throw so awaiters of saveNow() observe the typed error (e.g.
        // IndexLockBusyError) directly; flushSave() awaiters still see it
        // via _saveError. Fire-and-forget callers are shielded by the
        // catch attached in saveNow()/flushSave().
        throw err;
      } finally {
        this._writePromise = null;
      }
    })();
    this._writePromise = pump;
    return pump;
  }

  // Contract: _writePayload uses the injected _fs (never fs.promises direct)
  // so CLI seam fakes pass through the pump; the legacy lock is taken inside
  // the pump (one writer at a time) and disk state is reload-merged under
  // lock before writing, preserving concurrent updates instead of
  // last-writer-wins. Unique tmp per write avoids collisions (legacy seam).
  private async _writePayload(json: string): Promise<string> {
    if (this._fs.mkdir) await this._fs.mkdir(path.dirname(this._file), { recursive: true });
    else this._fs.mkdirSync(path.dirname(this._file), { recursive: true });
    const lockHandle = await this._acquireIndexLock();
    try {
      await this._reloadAndMergeDiskState();
      const merged = this._payloadSnapshotMerged(json);
      const tmp = `${this._file}.tmp-${process.pid}-${randomUUID()}`;
      try {
        if (this._fs.writeFile) await this._fs.writeFile(tmp, merged.json);
        else this._fs.writeFileSync(tmp, merged.json);
        if (this._fs.rename) await this._fs.rename(tmp, this._file);
        else this._fs.renameSync(tmp, this._file);
      } catch (writeErr) {
        try {
          if (this._fs.unlink) await this._fs.unlink(tmp);
          else this._fs.unlinkSync(tmp);
        } catch {
          // Best-effort tmp cleanup; preserve original writeErr.
        }
        throw writeErr;
      }
      this._baseJson = JSON.parse(merged.json) as IndexJson;
      this._lastWrittenSig = merged.sig;
      return merged.sig;
    } finally {
      await this._releaseIndexLock(lockHandle);
    }
  }

  private _payloadSnapshotMerged(fallbackJson: string): { sig: string; json: string } {
    const doc = this.toJSON();
    const sig = this._signature(doc);
    const fallbackSig = this._signature(JSON.parse(fallbackJson) as IndexJson);
    // No disk merge changed anything: persist the pump snapshot verbatim so
    // _lastWrittenSig converges in one write (legacy seam writes exactly
    // one tmp per saveNow). Only a real merge produces a new payload.
    if (sig === fallbackSig) {
      return { sig, json: fallbackJson };
    }
    const json = JSON.stringify(doc);
    this._payloadCache = { sig, json };
    return { sig, json };
  }

  private async _acquireIndexLock(): Promise<{ lockPath: string; token: string }> {
    const lockPath = `${this._file}.lock`;
    const deadline = this._now() + this._lockTimeoutMs;
    for (;;) {
      const token = `${process.pid}:${randomUUID()}:${this._now()}`;
      try {
        if (this._fs.writeFileExclusive) await this._fs.writeFileExclusive(lockPath, token);
        else this._fs.writeFileExclusiveSync(lockPath, token);
        return { lockPath, token };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === 'EPERM') {
          // Windows may report EPERM instead of EEXIST when wx collides with
          // an existing lockfile (e.g. transient sharing/AV contention). Only
          // treat it as contention when the lock is readable; otherwise keep
          // the original permission error visible to the caller.
          try {
            if (this._fs.readFile) await this._fs.readFile(lockPath, 'utf8');
            else this._fs.readFileSync(lockPath, 'utf8');
          } catch (probeError) {
            if ((probeError as { code?: unknown }).code === 'ENOENT') continue;
            throw error;
          }
        } else if (code !== 'EEXIST') {
          throw error;
        }
        if (await this._takeOverStaleLock(lockPath)) continue;
        if (this._now() >= deadline) throw new IndexLockBusyError();
        // P2(1): async backoff by default (event loop stays responsive);
        // injected sync waits (fake clocks) keep deterministic semantics.
        if (this._waitForLockRetry) this._waitForLockRetry(this._lockRetryIntervalMs);
        else await sleepAsync(this._lockRetryIntervalMs);
      }
    }
  }

  private async _takeOverStaleLock(lockPath: string): Promise<boolean> {
    let holderToken: string;
    try {
      holderToken = this._fs.readFile
        ? await this._fs.readFile(lockPath, 'utf8')
        : this._fs.readFileSync(lockPath, 'utf8');
    } catch {
      return false;
    }
    const holderTimestamp = Number(holderToken.slice(holderToken.lastIndexOf(':') + 1));
    if (!Number.isFinite(holderTimestamp)) return false;
    if (this._now() - holderTimestamp <= this._lockStaleMs) return false;
    try {
      if (this._fs.unlink) await this._fs.unlink(lockPath);
      else this._fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  private async _releaseIndexLock(handle: { lockPath: string; token: string }): Promise<void> {
    try {
      const current = this._fs.readFile
        ? await this._fs.readFile(handle.lockPath, 'utf8')
        : this._fs.readFileSync(handle.lockPath, 'utf8');
      if (current === handle.token) {
        if (this._fs.unlink) await this._fs.unlink(handle.lockPath);
        else this._fs.unlinkSync(handle.lockPath);
      }
    } catch {
      // Lock already gone or taken over: releasing must never throw.
    }
  }

  private async _reloadAndMergeDiskState(): Promise<void> {
    let diskJson: IndexJson;
    try {
      const raw = this._fs.readFile
        ? await this._fs.readFile(this._file, 'utf8')
        : this._fs.readFileSync(this._file, 'utf8');
      diskJson = JSON.parse(raw) as IndexJson;
    } catch {
      return;
    }
    // Perf15: disk identical to our last write => 3-way merge is the
    // identity (mergeIndexJsons(base, memory, base) === memory for every
    // node/meta key, by its own base-fingerprint rules). Skip the full
    // toJSON+merge+fromJSON rebuild (~170ms @20k nodes, bench2 flush).
    // The in-memory payload (incl. in-place P1-1 mutations) is untouched,
    // so the pump still persists it via _payloadSnapshotMerged below.
    if (this._signature(diskJson) === this._signature(this._baseJson)) return;
    // The merge result becomes memory; _baseJson only advances to it in
    // _writePayload once the write actually lands on disk (a failed write
    // must not make us believe the disk already carries the merge).
    this.fromJSON(mergeIndexJsons(this._baseJson, this.toJSON(), diskJson));
  }

  // P1-1 (Watchtower): a assinatura cobre o payload inteiro (rev+meta+nodes),
  // nao so rev+meta. Mutacoes in-place de node.parts/size/mtime/wrappedKey sem
  // changed()/rev++ (migrate-ttl, rekey, vault import) mudam o payload e
  // precisam persistir; _payloadCache so e reusado com sig identico.
  private _signature(payload?: IndexJson): string {
    const doc = payload ?? this.toJSON();
    return JSON.stringify({ rev: doc.rev, meta: doc.meta, nodes: doc.nodes });
  }

  private _payloadSnapshot(): { sig: string; json: string } {
    const doc = this.toJSON();
    const sig = this._signature(doc);
    if (this._payloadCache && this._payloadCache.sig === sig) return this._payloadCache;
    const json = JSON.stringify(doc);
    this._payloadCache = { sig, json };
    return this._payloadCache;
  }

  get(p: unknown): IndexNode | null {
    return this._nodes.get(keyOf(p)) || null;
  }

  list(p: unknown): IndexNode[] {
    const set = this._children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this._nodes.get(k)).filter((n): n is IndexNode => Boolean(n));
  }

  mkdirp(p: unknown, silent?: boolean): IndexNode {
    const n = normalizePath(p);
    if (n === '/') return this._nodes.get('/')!;
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('Existe um arquivo com esse nome'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node: IndexNode = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    this._markChanged(silent);
    return node;
  }

  _markChanged(silent?: boolean): void {
    if (silent) { this._rev++; return; }
    this.changed();
  }

  mkdir(p: unknown): IndexNode {
    const n = normalizePath(p);
    if (this.get(n)) throw Object.assign(new Error('Já existe'), { code: 'EEXIST' });
    this._requireParentDir(n, 'Pasta pai não existe');
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  _requireParentDir(normalizedPath: string, message: string): IndexNode {
    return requireParentDir(this, normalizedPath, message);
  }

  putFile(p: unknown, { size, parts, mtime, fileId, wrappedKey }: {
    size?: number;
    parts?: IndexPart[];
    mtime?: number;
    fileId?: string;
    wrappedKey?: unknown;
  }): IndexPart[] {
    const n = normalizePath(p);
    this._requireParentDir(n, 'Pasta pai não existe');
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('É uma pasta'), { code: 'EISDIR' });
    const now = Date.now();
    const node: IndexNode = {
      path: old ? old.path : n,
      type: 'file',
      size,
      parts,
      mtime: mtime || now,
      ctime: old ? old.ctime : now,
    };
    if (fileId) node.fileId = fileId;
    if (wrappedKey) node.wrappedKey = wrappedKey;
    this._upsertFileNode(n, old, node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  _upsertFileNode(normalizedPath: string, existing: IndexNode | null, node: IndexNode): void {
    upsertFileNode(this, normalizedPath, existing, node);
  }

  remove(p: unknown): IndexPart[] {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Não pode apagar a raiz'), { code: 'EPERM' });
    const node = this._nodes.get(k);
    if (!node) throw Object.assign(new Error('Não encontrado'), { code: 'ENOENT' });
    const removed: IndexPart[] = [];
    this._removeSubtree(k, removed);
    this._children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  _removeSubtree(key: string, removed: IndexPart[]): void {
    removeSubtree(this, key, removed);
  }

  _collectSubtree(key: string, items: IndexNode[] = []): IndexNode[] {
    return collectSubtree(this, key, items);
  }

  move(from: unknown, to: unknown, overwrite?: boolean): IndexPart[] {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = normalizePath(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    this._assertNotSelfDescendant(from, dst);
    this._requireParentDir(dst, 'Pasta destino não existe');
    const removed = this._removeConflictIfAllowed(from, dst, overwrite);
    this._relocateSubtree(from, src.path, dst);
    this.changed();
    return removed;
  }

  _assertNotSelfDescendant(from: unknown, dst: string): void {
    assertNotSelfDescendant(from, dst);
  }

  _removeConflictIfAllowed(from: unknown, dst: string, overwrite?: boolean): IndexPart[] {
    const existing = this.get(dst);
    if (!existing || keyOf(dst) === keyOf(from)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  _relocateSubtree(from: unknown, srcPath: string, dst: string): void {
    relocateSubtree(this, from, srcPath, dst);
  }

  copy(from: unknown, to: unknown, overwrite?: boolean): IndexPart[] {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = normalizePath(to);
    const removed = this._removeTargetIfAllowed(dst, overwrite);
    const items = this._collectSubtree(keyOf(from));
    for (const nd of items) {
      const cloned = JSON.parse(JSON.stringify(nd)) as IndexNode;
      cloned.path = dst + nd.path.slice(src.path.length);
      this._insert(cloned);
    }
    this.changed();
    return removed;
  }

  _removeTargetIfAllowed(dst: string, overwrite?: boolean): IndexPart[] {
    if (!this.get(dst)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  usedTags(): Set<string> {
    const tags = new Set<string>();
    for (const node of this._nodes.values()) {
      if (node.type === 'file') collectPartTags(node.parts, tags);
    }
    return tags;
  }

  stats(): IndexStats {
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    for (const node of this._nodes.values()) {
      if (node.type === 'file') { files++; bytes += node.size || 0; continue; }
      dirs++;
    }
    return { files, dirs: dirs - 1, bytes };
  }
}