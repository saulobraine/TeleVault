'use strict';

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { WEBDAV_CACHE_DIR_RE } from '../mount/constants';
import { clampTransfers } from '../tuning';

export interface DirtyVfsEntry {
  metaPath: string;
  dataPath: string;
  remotePath: string;
}

export interface VfsDirtyDrainerOptions {
  getCacheDir: () => string;
  uploadFile: (entry: DirtyVfsEntry) => Promise<void>;
  scanEntries?: (cacheDir: string, maxEntries?: number) => Promise<DirtyVfsEntry[]>;
  batchSize?: number;
  /** Delay before retrying dirty entries after a failed PUT. */
  retryBaseMs?: number;
  /** Upper bound for exponential retry backoff. */
  retryMaxMs?: number;
  getMaxConcurrent?: () => number;
  maxConcurrent?: number;
  log?: (...args: unknown[]) => void;
  onProgress?: () => void;
}

function buildRemotePath(relFromMetaRoot: string): string | null {
  const segments = relFromMetaRoot.split(/[\\/]+/).filter(Boolean);
  if (segments.length > 0 && WEBDAV_CACHE_DIR_RE.test(segments[0])) {
    segments.shift();
  }
  if (segments.length === 0) return null;
  return `/${segments.join('/')}`;
}

function tryReadDirtyFlag(metaPath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { Dirty?: unknown };
    return parsed?.Dirty === true;
  } catch {
    return false;
  }
}

export const DEFAULT_VFS_DRAIN_BATCH_SIZE = 20;

/**
 * Scans `cache/vfsMeta` using literal `fs.readdirSync` calls (safe with `[...]`
 * in filenames) and returns up to `maxEntries` `Dirty: true` entries whose local data file exists.
 */
export function scanDirtyVfsEntries(cacheDir: string, maxEntries = DEFAULT_VFS_DRAIN_BATCH_SIZE): DirtyVfsEntry[] {
  const vfsMetaRoot = path.join(cacheDir, 'vfsMeta');
  const vfsDataRoot = path.join(cacheDir, 'vfs');
  if (!fs.existsSync(vfsMetaRoot)) return [];

  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : Number.POSITIVE_INFINITY;
  const results: DirtyVfsEntry[] = [];
  const stack = [vfsMetaRoot];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= limit) break;
      const fullMetaPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(fullMetaPath);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!tryReadDirtyFlag(fullMetaPath)) continue;

      const relFromMeta = path.relative(vfsMetaRoot, fullMetaPath);
      const dataPath = path.join(vfsDataRoot, relFromMeta);
      try {
        if (!fs.existsSync(dataPath) || !fs.statSync(dataPath).isFile()) continue;
      } catch {
        continue;
      }
      const remotePath = buildRemotePath(relFromMeta);
      if (!remotePath) continue;
      results.push({ metaPath: fullMetaPath, dataPath, remotePath });
    }
  }
  return results;
}

/** Runs `scanDirtyVfsEntries` inside an isolated worker thread so large caches never block Electron's main thread. */
export function spawnVfsScanWorker(cacheDir: string, maxEntries = DEFAULT_VFS_DRAIN_BATCH_SIZE): Promise<DirtyVfsEntry[]> {
  return new Promise((resolve, reject) => {
    const workerPath = path.join(__dirname, 'vfs-scan-worker.js');
    const worker = new Worker(workerPath, { workerData: { cacheDir, maxEntries } });
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    worker.once('message', (msg: { ok?: boolean; entries?: DirtyVfsEntry[]; error?: string }) => {
      if (msg?.ok) {
        finish(() => resolve(Array.isArray(msg.entries) ? msg.entries : []));
        return;
      }
      finish(() => reject(new Error(msg?.error || 'VFS scan worker failed')));
    });

    worker.once('error', (err) => finish(() => reject(err)));
    worker.once('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error(`VFS scan worker exited with code ${code}`)));
    });
  });
}

/** Marks a `vfsMeta` JSON file as `Dirty: false` atomically (with direct fallback). */
export function markVfsEntryClean(metaPath: string): void {
  const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
  parsed.Dirty = false;
  const serialized = JSON.stringify(parsed);
  const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, metaPath);
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    fs.writeFileSync(metaPath, serialized, 'utf8');
  }
}

/** Asynchronously marks a `vfsMeta` JSON file as `Dirty: false` without blocking the main thread. */
export async function markVfsEntryCleanAsync(metaPath: string): Promise<void> {
  const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as Record<string, unknown>;
  parsed.Dirty = false;
  const serialized = JSON.stringify(parsed);
  const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fsp.writeFile(tmpPath, serialized, 'utf8');
    await fsp.rename(tmpPath, metaPath);
  } catch {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    await fsp.writeFile(metaPath, serialized, 'utf8');
  }
}

interface DrainWindowState {
  cacheDir: string;
  scan: (cacheDir: string, maxEntries?: number) => Promise<DirtyVfsEntry[]>;
  batchSize: number;
  attempted: Set<string>;
  queue: DirtyVfsEntry[];
  cursor: number;
  activeWorkers: number;
  refilling: boolean;
  exhausted: boolean;
  awaitingCleanForRefill: boolean;
}

/** Drains pending `cache/vfsMeta` dirty uploads through DriveServer with dynamic concurrency. */
export class VfsDirtyDrainer {
  private readonly _opts: VfsDirtyDrainerOptions;
  private _runningPromise: Promise<void> | null = null;
  private _stopped = false;
  private _draining = false;
  private _remainingCount: number | null = null;
  private _cleanedTotal = 0;
  private _spawnMore: (() => void) | null = null;
  private _retryTimer: ReturnType<typeof setTimeout> | null = null;
  private _retryAttempt = 0;
  private _failedInRun = false;

  constructor(opts: VfsDirtyDrainerOptions) {
    this._opts = opts;
  }

  get isDraining(): boolean {
    return this._draining;
  }

  getRemainingCount(): number | null {
    return this._remainingCount;
  }

  getCleanedCount(): number {
    return this._cleanedTotal;
  }

  trigger(): Promise<void> {
    if (this._stopped) return Promise.resolve();
    if (this._runningPromise) return this._runningPromise;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this._failedInRun = false;
    this._draining = true;
    this._runningPromise = this._drain()
      .catch((err: unknown) => {
        this._failedInRun = true;
        const msg = err instanceof Error ? err.message : String(err);
        this._opts.log?.(`[vfs-drain] lote falhou; permanecem Dirty para retry: ${msg}`);
      })
      .finally(() => {
        this._draining = false;
        this._runningPromise = null;
        this._spawnMore = null;
        if (this._failedInRun && !this._stopped) this._scheduleRetry();
        else this._retryAttempt = 0;
      });
    return this._runningPromise;
  }

  notifyConcurrencyChange(): void {
    this._spawnMore?.();
  }

  stop(): void {
    this._stopped = true;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  }

  private _scheduleRetry(): void {
    if (this._retryTimer || this._stopped) return;
    const baseMs = Math.max(1, Math.floor(this._opts.retryBaseMs ?? 30_000));
    const maxMs = Math.max(baseMs, Math.floor(this._opts.retryMaxMs ?? 5 * 60_000));
    const delayMs = Math.min(maxMs, baseMs * (2 ** Math.min(this._retryAttempt, 10)));
    this._retryAttempt++;
    this._opts.log?.(`[vfs-drain] retry agendado em ${Math.ceil(delayMs / 1000)}s; os itens permanecem pendentes.`);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      void this.trigger();
    }, delayMs);
    // Ref'ed on purpose (fix #151 family): after a failed refill this timer
    // can be the only live handle; unref lets the loop drain and the test
    // worker dies cancelledByParent instead of observing the retry.
  }

  private _targetConcurrency(): number {
    const raw = this._opts.getMaxConcurrent ? this._opts.getMaxConcurrent() : this._opts.maxConcurrent;
    return clampTransfers(raw);
  }

  private _collectFreshEntries(rawQueue: DirtyVfsEntry[], attempted: Set<string>): DirtyVfsEntry[] {
    const fresh: DirtyVfsEntry[] = [];
    for (const entry of rawQueue) {
      if (attempted.has(entry.metaPath)) continue;
      attempted.add(entry.metaPath);
      fresh.push(entry);
    }
    return fresh;
  }

  private _applyRefillResult(state: DrainWindowState, rawCount: number, fresh: DirtyVfsEntry[]): void {
    if (fresh.length > 0) {
      state.queue.push(...fresh);
      this._remainingCount = (this._remainingCount ?? 0) + fresh.length;
      this._opts.log?.(`[vfs-drain] reposicao deslizante: +${fresh.length} arquivo(s) pendente(s).`);
    }
    if (rawCount < state.batchSize) {
      state.exhausted = true;
      return;
    }
    if (fresh.length === 0 && state.activeWorkers === 0) {
      state.exhausted = true;
      return;
    }
    if (fresh.length === 0) {
      state.awaitingCleanForRefill = true;
    }
  }

  private async _processEntry(entry: DirtyVfsEntry): Promise<void> {
    try {
      await this._opts.uploadFile(entry);
      await markVfsEntryCleanAsync(entry.metaPath);
      this._cleanedTotal += 1;
      if (this._remainingCount !== null) this._remainingCount = Math.max(0, this._remainingCount - 1);
      this._opts.onProgress?.();
    } catch (err) {
      this._failedInRun = true;
      const msg = err instanceof Error ? err.message : String(err);
      this._opts.log?.(`[vfs-drain] falha ao enviar ${entry.remotePath}: ${msg}; item mantido Dirty para retry.`);
    }
  }

  private async _drain(): Promise<void> {
    const cacheDir = this._opts.getCacheDir();
    const scan = this._opts.scanEntries ?? spawnVfsScanWorker;
    const batchSize = Math.max(1, Math.floor(Number(this._opts.batchSize) || DEFAULT_VFS_DRAIN_BATCH_SIZE));
    const state: DrainWindowState = {
      cacheDir,
      scan,
      batchSize,
      attempted: new Set<string>(),
      queue: [],
      cursor: 0,
      activeWorkers: 0,
      refilling: false,
      exhausted: false,
      awaitingCleanForRefill: false,
    };

    const initialRaw = await scan(cacheDir, batchSize);
    const initialFresh = this._collectFreshEntries(initialRaw, state.attempted);
    if (initialFresh.length === 0) {
      this._remainingCount = 0;
      return;
    }
    state.queue.push(...initialFresh);
    state.exhausted = initialRaw.length < batchSize;
    this._remainingCount = state.queue.length;
    this._opts.log?.(`[vfs-drain] lote de ${initialFresh.length} arquivo(s) pendente(s) em vfsMeta; iniciando envio.`);
    await this._runSlidingWindow(state);
  }

  private _runSlidingWindow(state: DrainWindowState): Promise<void> {
    return new Promise<void>((resolve) => {
      const checkDone = (): void => {
        if (state.activeWorkers > 0 || state.refilling) return;
        if (this._stopped) {
          resolve();
          return;
        }
        if (state.cursor < state.queue.length) return;
        if (!state.exhausted) {
          state.awaitingCleanForRefill = false;
          void maybeRefill();
          return;
        }
        resolve();
      };

      const maybeRefill = async (): Promise<void> => {
        if (this._stopped || state.refilling || state.exhausted || state.awaitingCleanForRefill) return;
        if (state.queue.length - state.cursor >= this._targetConcurrency()) return;
        state.refilling = true;
        try {
          const raw = await state.scan(state.cacheDir, state.batchSize);
          const fresh = this._collectFreshEntries(raw, state.attempted);
          this._applyRefillResult(state, raw.length, fresh);
        } catch (err) {
          this._failedInRun = true;
          const msg = err instanceof Error ? err.message : String(err);
          this._opts.log?.(`[vfs-drain] falha ao reescanear vfsMeta: ${msg}`);
          state.exhausted = true;
        } finally {
          state.refilling = false;
          spawnMore();
        }
      };

      const runWorker = async (): Promise<void> => {
        try {
          while (!this._stopped) {
            if (state.activeWorkers > this._targetConcurrency()) return;
            if (state.cursor >= state.queue.length) return;
            const entry = state.queue[state.cursor++];
            await this._processEntry(entry);
            state.awaitingCleanForRefill = false;
            void maybeRefill();
          }
        } finally {
          state.activeWorkers--;
          checkDone();
        }
      };

      const spawnMore = (): void => {
        const available = state.queue.length - state.cursor;
        const target = Math.min(this._targetConcurrency(), available + state.activeWorkers);
        while (!this._stopped && state.cursor < state.queue.length && state.activeWorkers < target) {
          state.activeWorkers++;
          void runWorker();
        }
        void maybeRefill();
        checkDone();
      };

      this._spawnMore = spawnMore;
      spawnMore();
    });
  }
}
