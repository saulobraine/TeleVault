'use strict';

import { conflictCopyPath } from './sync-state';
import { isExcludedPath } from './sync-exclude';
import type { RemoteEntry } from './discovery';
import type { SyncJournalEntry, SyncJournalStore } from './sync-journal';

export class SuppressedPaths {
  private readonly _ttlMs: number;
  private readonly _now: () => number;
  private readonly _until = new Map<string, number>();

  constructor(ttlMs = 3000, now: () => number = () => Date.now()) {
    this._ttlMs = ttlMs;
    this._now = now;
  }

  suppress(relPath: string): void {
    const key = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    this._until.set(key, this._now() + this._ttlMs);
  }

  isSuppressed(relPath: string): boolean {
    const key = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const exp = this._until.get(key);
    if (exp === undefined) return false;
    if (this._now() <= exp) return true;
    this._until.delete(key);
    return false;
  }
}

export interface PlaceholderOps {
  createPlaceholder(relPath: string, entry: RemoteEntry): Promise<void>;
  updatePlaceholder(relPath: string, opts: { entry: RemoteEntry; dehydrate: boolean }): Promise<void>;
  deletePlaceholder(relPath: string): Promise<void>;
  renamePlaceholder(fromPath: string, toPath: string): Promise<void>;
  copyToConflict(relPath: string, conflictPath: string): Promise<void>;
}

export interface ReconcilerOptions {
  journal: SyncJournalStore;
  placeholderOps: PlaceholderOps;
  suppressedPaths: SuppressedPaths;
  now?: () => number;
  maxDeletes?: number;
  maxDeleteRatio?: number;
  log?: (...args: unknown[]) => void;
}

const DEFAULT_RECONCILE_MAX_DELETES = 25;
const DEFAULT_RECONCILE_MAX_DELETE_RATIO = 0.10;

export class CfApiReconciler {
  private readonly _journal: SyncJournalStore;
  private readonly _ops: PlaceholderOps;
  private readonly _suppressed: SuppressedPaths;
  private readonly _now: () => number;
  private readonly _maxDeletes: number;
  private readonly _maxDeleteRatio: number;
  private readonly _log: (...args: unknown[]) => void;

  constructor(opts: ReconcilerOptions) {
    this._journal = opts.journal;
    this._ops = opts.placeholderOps;
    this._suppressed = opts.suppressedPaths;
    this._now = opts.now ?? (() => Date.now());
    this._maxDeletes = opts.maxDeletes ?? DEFAULT_RECONCILE_MAX_DELETES;
    this._maxDeleteRatio = opts.maxDeleteRatio ?? DEFAULT_RECONCILE_MAX_DELETE_RATIO;
    this._log = opts.log ?? (() => {});
  }

  async reconcile(remoteEntries: RemoteEntry[]): Promise<void> {
    const remoteByPath = new Map<string, RemoteEntry>();
    const remoteById = new Map<string, RemoteEntry>();
    for (const entry of remoteEntries) {
      if (isExcludedPath(entry.path)) continue;
      remoteByPath.set(entry.path, entry);
      remoteById.set(entry.id, entry);
    }

    const journalById = new Map<string, SyncJournalEntry>();
    for (const j of this._journal.list()) {
      if (j.remoteFileId) journalById.set(j.remoteFileId, j);
    }

    const handledPaths = new Set<string>();
    for (const remote of remoteByPath.values()) {
      await this._reconcileRemoteEntry(remote, journalById, handledPaths);
    }

    const inSyncCount = this._journal.list().filter((entry) => entry.inSync).length;
    const pendingDeletes = this._journal.list()
      .filter((existing) => existing.inSync
        && !handledPaths.has(existing.path)
        && !(existing.remoteFileId && remoteById.has(existing.remoteFileId)))
      .sort((a, b) => {
        const depth = (value: string): number => value.split('/').filter(Boolean).length;
        return depth(b.path) - depth(a.path) || b.path.length - a.path.length;
      });
    const suspiciousEmptyRemote = remoteEntries.length === 0 && inSyncCount > 0;
    const deleteRatio = inSyncCount > 0 ? pendingDeletes.length / inSyncCount : 0;
    const exceedsThreshold = pendingDeletes.length > this._maxDeletes || deleteRatio > this._maxDeleteRatio;
    if (suspiciousEmptyRemote || (pendingDeletes.length > 0 && exceedsThreshold)) {
      const sample = pendingDeletes.slice(0, 5).map((entry) => entry.path).join(', ');
      this._log(`[cfapi] Reconciler bloqueando ${pendingDeletes.length}/${inSyncCount} deleção(ões) remota(s) suspeita(s) (remoteEntries=${remoteEntries.length}, amostra: ${sample}).`);
    } else {
      for (const existing of pendingDeletes) {
        await this._handleRemoteDelete(existing);
      }
    }

    await this._journal.save();
  }

  private async _reconcileRemoteEntry(
    remote: RemoteEntry,
    journalById: Map<string, SyncJournalEntry>,
    handledPaths: Set<string>,
  ): Promise<void> {
    const existingByPath = this._journal.get(remote.path);
    if (existingByPath) {
      handledPaths.add(remote.path);
      await this._handleExistingPath(remote, existingByPath);
      return;
    }

    const movedFrom = journalById.get(remote.id);
    if (movedFrom) {
      handledPaths.add(movedFrom.path);
      handledPaths.add(remote.path);
      await this._handleRemoteRename(movedFrom, remote);
      return;
    }

    handledPaths.add(remote.path);
    await this._handleRemoteCreate(remote);
  }

  private async _handleRemoteCreate(remote: RemoteEntry): Promise<void> {
    this._suppressed.suppress(remote.path);
    await this._ops.createPlaceholder(remote.path, remote);
    this._journal.upsert({
      path: remote.path,
      type: remote.type,
      remoteFileId: remote.id,
      size: remote.size,
      remoteMtimeMs: remote.mtimeMs,
      localFileId: null,
      lastUsn: this._journal.lastUsn,
      localMtimeMs: remote.mtimeMs,
      pinState: 'unspecified',
      hydrated: false,
      inSync: true,
      lastError: null,
      conflictOrigin: null,
    });
  }

  private async _handleExistingPath(remote: RemoteEntry, existing: SyncJournalEntry): Promise<void> {
    const unchanged = existing.size === remote.size && existing.remoteMtimeMs === remote.mtimeMs;
    if (unchanged) return;

    if (!existing.inSync) {
      const conflictPath = conflictCopyPath(remote.path, this._now());
      this._suppressed.suppress(conflictPath);
      this._suppressed.suppress(remote.path);
      await this._ops.copyToConflict(remote.path, conflictPath);
      await this._ops.updatePlaceholder(remote.path, { entry: remote, dehydrate: true });
      this._journal.upsert({
        ...existing,
        size: remote.size,
        remoteMtimeMs: remote.mtimeMs,
        hydrated: false,
        inSync: true,
        conflictOrigin: conflictPath,
      });
      return;
    }

    this._suppressed.suppress(remote.path);
    await this._ops.updatePlaceholder(remote.path, { entry: remote, dehydrate: true });
    this._journal.upsert({
      ...existing,
      size: remote.size,
      remoteMtimeMs: remote.mtimeMs,
      hydrated: false,
    });
  }

  private async _handleRemoteRename(movedFrom: SyncJournalEntry, remote: RemoteEntry): Promise<void> {
    this._suppressed.suppress(movedFrom.path);
    this._suppressed.suppress(remote.path);
    await this._ops.renamePlaceholder(movedFrom.path, remote.path);
    this._journal.rename(movedFrom.path, remote.path);
  }

  private async _handleRemoteDelete(existing: SyncJournalEntry): Promise<void> {
    if (!existing.inSync) return;
    const hasDirtyDescendant = this._journal.list().some((entry) =>
      entry.path.startsWith(`${existing.path}/`) && !entry.inSync,
    );
    if (hasDirtyDescendant) return;
    this._suppressed.suppress(existing.path);
    await this._ops.deletePlaceholder(existing.path);
    this._journal.remove(existing.path);
  }
}
