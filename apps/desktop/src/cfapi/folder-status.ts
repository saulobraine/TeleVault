'use strict';

import { isExcludedPath } from './sync-exclude';

export type FileSyncVisualState =
  | 'online-only'
  | 'hydrated'
  | 'pinned'
  | 'syncing'
  | 'pending'
  | 'error'
  | 'conflict'
  | 'ignored';

export type FolderAggregatedState =
  | 'error'
  | 'conflict'
  | 'syncing'
  | 'pending'
  | 'pinned-all'
  | 'hydrated-any'
  | 'online-only';

export interface FolderStatusOptions {
  debounceMs?: number;
  setInSyncState: (folderPath: string, inSync: boolean) => Promise<void>;
  notifyShellItem: (folderPath: string) => Promise<void>;
}

const NOT_IN_SYNC_STATES = new Set<FolderAggregatedState>(['error', 'conflict', 'syncing', 'pending']);

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function ancestorFolders(relPath: string): string[] {
  const parts = normalizeRelPath(relPath).split('/').filter((p) => p.length > 0);
  const folders: string[] = [];
  for (let i = parts.length - 1; i >= 1; i--) {
    folders.push(parts.slice(0, i).join('/'));
  }
  return folders;
}

function aggregateStates(states: FileSyncVisualState[]): FolderAggregatedState {
  if (states.includes('error')) return 'error';
  if (states.includes('conflict')) return 'conflict';
  if (states.includes('syncing')) return 'syncing';
  if (states.includes('pending')) return 'pending';
  const active = states.filter((s) => s !== 'ignored');
  if (active.length > 0 && active.every((s) => s === 'pinned')) return 'pinned-all';
  if (active.some((s) => s === 'hydrated' || s === 'pinned')) return 'hydrated-any';
  return 'online-only';
}

/** Same precedence as {@link aggregateStates}, in O(1) over a per-state tally. */
function aggregateCounts(counts: Map<FileSyncVisualState, number>): FolderAggregatedState {
  if (counts.has('error')) return 'error';
  if (counts.has('conflict')) return 'conflict';
  if (counts.has('syncing')) return 'syncing';
  if (counts.has('pending')) return 'pending';
  let total = 0;
  for (const count of counts.values()) total += count;
  const pinned = counts.get('pinned') ?? 0;
  const active = total - (counts.get('ignored') ?? 0);
  if (active > 0 && pinned === active) return 'pinned-all';
  if (pinned > 0 || (counts.get('hydrated') ?? 0) > 0) return 'hydrated-any';
  return 'online-only';
}

export class FolderStatusAggregator {
  private readonly _opts: FolderStatusOptions;
  private readonly _debounceMs: number;
  private readonly _fileStates = new Map<string, FileSyncVisualState>();
  private readonly _folderStates = new Map<string, FolderAggregatedState>();
  private readonly _timers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Per-folder tally of the child states, kept incrementally. Recomputing from a
   * scan of every known file is O(files) per bumped folder, which turns a burst
   * of N file updates into O(N²) and freezes the main thread for seconds on a
   * 13k-file vault.
   */
  private readonly _counts = new Map<string, Map<FileSyncVisualState, number>>();

  constructor(opts: FolderStatusOptions) {
    this._opts = opts;
    this._debounceMs = opts.debounceMs ?? 150;
  }

  setFileState(relPath: string, state: FileSyncVisualState): void {
    const key = normalizeRelPath(relPath);
    if (!key || isExcludedPath(key) || state === 'ignored') return;
    const previous = this._fileStates.get(key);
    if (previous === state) return;
    this._fileStates.set(key, state);
    for (const folder of ancestorFolders(key)) {
      this._adjustFolder(folder, previous, state);
      this._recomputeFolder(folder);
    }
  }

  removeFile(relPath: string): void {
    const key = normalizeRelPath(relPath);
    const previous = this._fileStates.get(key);
    if (previous === undefined || !this._fileStates.delete(key)) return;
    for (const folder of ancestorFolders(key)) {
      this._adjustFolder(folder, previous, null);
      this._recomputeFolder(folder);
    }
  }

  getFolderState(folderPath: string): FolderAggregatedState {
    return this._folderStates.get(normalizeRelPath(folderPath)) ?? 'online-only';
  }

  getFileState(relPath: string): FileSyncVisualState | undefined {
    return this._fileStates.get(normalizeRelPath(relPath));
  }

  dispose(): void {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }

  /** Adds `next` and removes `prev` from a folder's tally. */
  private _adjustFolder(folderPath: string, prev: FileSyncVisualState | undefined, next: FileSyncVisualState | null): void {
    let counts = this._counts.get(folderPath);
    if (!counts) {
      counts = new Map();
      this._counts.set(folderPath, counts);
    }
    if (prev !== undefined) {
      const remaining = (counts.get(prev) ?? 0) - 1;
      if (remaining > 0) counts.set(prev, remaining);
      else counts.delete(prev);
    }
    if (next !== null) counts.set(next, (counts.get(next) ?? 0) + 1);
  }

  private _recomputeFolder(folderPath: string): void {
    const counts = this._counts.get(folderPath);
    const nextState = counts && counts.size > 0 ? aggregateCounts(counts) : 'online-only';
    const prevState = this._folderStates.get(folderPath);
    this._folderStates.set(folderPath, nextState);
    if (prevState === nextState) return;
    this._scheduleNotify(folderPath, nextState);
  }

  private _scheduleNotify(folderPath: string, state: FolderAggregatedState): void {
    const existing = this._timers.get(folderPath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this._timers.delete(folderPath);
      const inSync = !NOT_IN_SYNC_STATES.has(state);
      // Both calls are fire-and-forget; without a handler a rejection here
      // (sidecar timeout, path no longer a placeholder, ...) became an
      // unhandledRejection the crash guard wrote to crash-reports.
      Promise.resolve(this._opts.setInSyncState(folderPath, inSync)).catch(() => {});
      Promise.resolve(this._opts.notifyShellItem(folderPath)).catch(() => {});
    }, this._debounceMs);
    this._timers.set(folderPath, timer);
  }
}
