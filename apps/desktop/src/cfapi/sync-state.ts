'use strict';
// CfApi Phase 2: sync-state machine plus conflict and rename policies.
// Pure logic — no I/O, no Windows calls — so it is unit-testable without a
// real SyncRoot, network, or the Rust sidecar.

/** Tri-state mirror of CF_IN_SYNC_STATE (cldapi.h). */
export type SyncState = 'unknown' | 'in-sync' | 'not-in-sync';

export const CF_IN_SYNC_STATE = {
  NONE: 0,
  IN_SYNC: 1,
  NOT_IN_SYNC: 2,
} as const;

export function toCfInSyncState(state: SyncState): number {
  if (state === 'in-sync') return CF_IN_SYNC_STATE.IN_SYNC;
  if (state === 'not-in-sync') return CF_IN_SYNC_STATE.NOT_IN_SYNC;
  return CF_IN_SYNC_STATE.NONE;
}

export interface SyncStateEntry {
  readonly state: SyncState;
  readonly since: number;
  readonly attempts: number;
  /** mtime of the last local write seen for this path (conflict detection). */
  readonly lastChangeAt?: number;
  /** mtime of the last remote change seen for this path, if any. */
  readonly remoteChangeAt?: number | null;
  /** True while another process holds the file open for writing. */
  readonly openHandle?: boolean;
}

/** Per-path state table; `attempts` counts consecutive not-in-sync marks. */
export class SyncStateTracker {
  private readonly _entries = new Map<string, SyncStateEntry>();

  mark(path: string, state: SyncState, now: number = Date.now()): SyncStateEntry {
    const prev = this._entries.get(path);
    const attempts = state === 'not-in-sync' ? (prev ? prev.attempts + 1 : 1) : 0;
    const entry: SyncStateEntry = {
      state,
      since: now,
      attempts,
      // Carry observation fields forward: they describe the file, not the state.
      lastChangeAt: prev?.lastChangeAt,
      remoteChangeAt: prev?.remoteChangeAt,
      openHandle: prev?.openHandle,
    };
    this._entries.set(path, entry);
    return entry;
  }

  /** Records the last local write mtime, keeping the current state. */
  observeLocalChange(path: string, mtimeMs: number | null, openHandle = false): void {
    const prev = this._entries.get(path);
    this._entries.set(path, {
      state: prev?.state ?? 'unknown',
      since: prev?.since ?? Date.now(),
      attempts: prev?.attempts ?? 0,
      lastChangeAt: mtimeMs ?? undefined,
      remoteChangeAt: prev?.remoteChangeAt ?? null,
      openHandle,
    });
  }

  /** Records a remote-side change, used by the conflict policy. */
  observeRemoteChange(path: string, at: number | null): void {
    const prev = this._entries.get(path);
    this._entries.set(path, {
      state: prev?.state ?? 'unknown',
      since: prev?.since ?? Date.now(),
      attempts: prev?.attempts ?? 0,
      lastChangeAt: prev?.lastChangeAt,
      remoteChangeAt: at,
      openHandle: prev?.openHandle ?? false,
    });
  }

  stateOf(path: string): SyncState {
    const entry = this._entries.get(path);
    return entry ? entry.state : 'unknown';
  }

  isInSync(path: string): boolean {
    return this.stateOf(path) === 'in-sync';
  }

  entryOf(path: string): SyncStateEntry | null {
    return this._entries.get(path) ?? null;
  }

  /** Paths currently flagged not-in-sync, in insertion order. */
  pendingPaths(): string[] {
    const out: string[] = [];
    for (const [path, entry] of this._entries) {
      if (entry.state === 'not-in-sync') out.push(path);
    }
    return out;
  }

  move(from: string, to: string): void {
    const entry = this._entries.get(from);
    if (!entry) return;
    this._entries.delete(from);
    this._entries.set(to, entry);
  }

  forget(path: string): void {
    this._entries.delete(path);
  }

  clear(): void {
    this._entries.clear();
  }
}

/** What an upload in flight should do when the file changes under it. */
export type DuringUploadAction = 'noop' | 'requeue' | 'conflict-copy' | 'keep-remote';

/**
 * Filesystem mtimes and `Date.now()` are read through different clocks at
 * different instants, so the same write can be observed a millisecond or two
 * apart — and coarse-granularity volumes (FAT's 2 s buckets, SMB, an NTP
 * correction) can report them as identical. Without slack, a file written and
 * discovered in the same tick looks "edited during the upload" and is dropped
 * instead of shipped. 2 ms absorbs that skew while staying far below any real
 * write duration, so a genuine mid-upload rewrite still requeues.
 */
export const LOCAL_EDIT_EPSILON_MS = 2;

export interface DuringUploadInput {
  /** mtime of the last local write, or null if the file was not touched. */
  readonly localChangedAt: number | null;
  /** mtime of the last remote change, or null if the remote did not move. */
  readonly remoteChangedAt: number | null;
  /** Wall clock when this upload began. */
  readonly uploadStartedAt: number;
  /** True when another process still holds the file open for writing. */
  readonly hasOpenHandle: boolean;
}

/**
 * Local edits after upload start are re-queued; a concurrent remote edit that
 * also has local edits becomes a conflict copy (local wins the name, remote is
 * preserved under a sibling). A remote-only edit keeps the remote version.
 * An open handle forces a requeue so half-written bytes never ship.
 */
export function decideDuringUpload(input: DuringUploadInput): DuringUploadAction {
  const localEdited = input.localChangedAt !== null
    && input.localChangedAt > input.uploadStartedAt + LOCAL_EDIT_EPSILON_MS;
  const remoteEdited = input.remoteChangedAt !== null && input.remoteChangedAt > input.uploadStartedAt;
  if (input.hasOpenHandle && !remoteEdited) return 'requeue';
  if (localEdited && remoteEdited) return 'conflict-copy';
  if (localEdited) return 'requeue';
  if (remoteEdited) return 'keep-remote';
  return 'noop';
}

/** What to do when a local rename races a remote rename of the same node. */
export type RenameAction = 'apply-local' | 'apply-remote' | 'conflict-copy';

export interface RenameRaceInput {
  readonly localFrom: string;
  readonly localTo: string;
  readonly localAt: number;
  readonly remoteFrom: string | null;
  readonly remoteTo: string | null;
  readonly remoteAt: number | null;
  /** Two renames this close together to different targets are a conflict. */
  readonly windowMs?: number;
}

export function resolveRenameRace(input: RenameRaceInput): RenameAction {
  if (!input.remoteFrom || !input.remoteTo || input.remoteAt === null) return 'apply-local';
  if (input.localTo === input.remoteTo) return 'apply-local';
  const windowMs = input.windowMs ?? 2000;
  const gap = Math.abs(input.remoteAt - input.localAt);
  if (gap <= windowMs) return 'conflict-copy';
  return input.remoteAt > input.localAt ? 'apply-remote' : 'apply-local';
}

/**
 * Sibling name for a conflict copy: local edits keep the original name and the
 * remote version is preserved under a timestamped sibling, so neither is lost.
 */
export function conflictCopyPath(path: string, at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${dir}${name} (conflito ${stamp})`;
  return `${dir}${name.slice(0, dot)} (conflito ${stamp})${name.slice(dot)}`;
}
