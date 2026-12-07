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

export class FolderStatusAggregator {
  private readonly _opts: FolderStatusOptions;
  private readonly _debounceMs: number;
  private readonly _fileStates = new Map<string, FileSyncVisualState>();
  private readonly _folderStates = new Map<string, FolderAggregatedState>();
  private readonly _timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(opts: FolderStatusOptions) {
    this._opts = opts;
    this._debounceMs = opts.debounceMs ?? 150;
  }

  setFileState(relPath: string, state: FileSyncVisualState): void {
    const key = normalizeRelPath(relPath);
    if (!key || isExcludedPath(key) || state === 'ignored') return;
    this._fileStates.set(key, state);
    for (const folder of ancestorFolders(key)) {
      this._recomputeFolder(folder);
    }
  }

  removeFile(relPath: string): void {
    const key = normalizeRelPath(relPath);
    if (!this._fileStates.delete(key)) return;
    for (const folder of ancestorFolders(key)) {
      this._recomputeFolder(folder);
    }
  }

  getFolderState(folderPath: string): FolderAggregatedState {
    return this._folderStates.get(normalizeRelPath(folderPath)) ?? 'online-only';
  }

  dispose(): void {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }

  private _recomputeFolder(folderPath: string): void {
    const prefix = `${folderPath}/`;
    const childStates: FileSyncVisualState[] = [];
    for (const [filePath, state] of this._fileStates.entries()) {
      if (filePath.startsWith(prefix)) childStates.push(state);
    }
    const nextState = aggregateStates(childStates);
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
      void this._opts.setInSyncState(folderPath, inSync);
      void this._opts.notifyShellItem(folderPath);
    }, this._debounceMs);
    this._timers.set(folderPath, timer);
  }
}
