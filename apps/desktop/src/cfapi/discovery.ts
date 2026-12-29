'use strict';

import { isExcludedPath } from './sync-exclude';
import type { JournalEntryType, PinState, SyncJournalEntry, SyncJournalStore } from './sync-journal';

export interface RemoteEntry {
  path: string;
  type: JournalEntryType;
  id: string;
  size: number;
  mtimeMs: number;
}

export interface DiskEntry {
  path: string;
  type: JournalEntryType;
  size: number;
  mtimeMs: number;
  localFileId: string | null;
  pinState: PinState;
  hydrated: boolean;
  isPlaceholder?: boolean;
  /** False means the sidecar metadata probe failed; local sync must fail closed. */
  placeholderKnown?: boolean;
}

export interface UsnChange {
  usn: number;
  path: string;
  oldPath?: string;
  reason: 'create' | 'edit' | 'rename' | 'delete' | 'pin';
  pinState?: PinState;
}

export interface UsnSource {
  queryUsnJournal(): Promise<{ journalId: string; nextUsn: number } | null>;
  readUsnChanges(journalId: string, sinceUsn: number): Promise<{ wrapped: boolean; nextUsn: number; changes: UsnChange[] }>;
}

export interface BootDiscoveryOptions {
  journal: SyncJournalStore;
  remoteEntries: RemoteEntry[];
  diskEntries: DiskEntry[];
  /** False when the disk scan was partial/errored; blocks all onLocalDelete calls. */
  diskScanComplete?: boolean;
  /** Circuit-breaker absolute cap for boot deletes. Default 25. */
  maxBootDeletes?: number;
  /** Circuit-breaker ratio cap relative to journal size. Default 0.10 (10%). */
  maxBootDeleteRatio?: number;
  log?: (...args: unknown[]) => void;
  usnSource?: UsnSource;
  onLocalCreate: (relPath: string) => Promise<void>;
  onLocalEdit: (relPath: string) => Promise<void>;
  onLocalRename: (fromPath: string, toPath: string) => Promise<void>;
  onLocalDelete: (relPath: string) => Promise<void>;
  onPinChange: (relPath: string, pinState: PinState) => Promise<void>;
}

const DEFAULT_MAX_BOOT_DELETES = 25;
const DEFAULT_MAX_BOOT_DELETE_RATIO = 0.10;

async function processPinChange(
  disk: DiskEntry,
  prev: SyncJournalEntry | undefined,
  onPinChange: (relPath: string, pinState: PinState) => Promise<void>,
): Promise<void> {
  if (disk.pinState === 'pinned' && !disk.hydrated) {
    await onPinChange(disk.path, 'pinned');
    return;
  }
  if (disk.pinState === 'unpinned' && disk.hydrated) {
    await onPinChange(disk.path, 'unpinned');
    return;
  }
  if (prev && prev.pinState !== disk.pinState && (disk.pinState === 'pinned' || disk.pinState === 'unpinned')) {
    await onPinChange(disk.path, disk.pinState);
  }
}

async function applyUsnChanges(
  changes: UsnChange[],
  opts: BootDiscoveryOptions,
): Promise<void> {
  for (const change of changes) {
    if (isExcludedPath(change.path)) continue;
    if (change.reason === 'create') await opts.onLocalCreate(change.path);
    if (change.reason === 'edit') await opts.onLocalEdit(change.path);
    if (change.reason === 'rename' && change.oldPath) await opts.onLocalRename(change.oldPath, change.path);
    if (change.reason === 'delete') await opts.onLocalDelete(change.path);
    if (change.reason === 'pin' && change.pinState) await opts.onPinChange(change.path, change.pinState);
  }
}

function indexDiskEntries(diskEntries: DiskEntry[]): {
  diskByPath: Map<string, DiskEntry>;
  diskById: Map<string, DiskEntry>;
} {
  const diskByPath = new Map<string, DiskEntry>();
  const diskById = new Map<string, DiskEntry>();
  for (const entry of diskEntries) {
    if (isExcludedPath(entry.path)) continue;
    diskByPath.set(entry.path, entry);
    if (entry.localFileId) diskById.set(entry.localFileId, entry);
  }
  return { diskByPath, diskById };
}

function indexRemoteEntries(remoteEntries: RemoteEntry[]): {
  remoteByPath: Map<string, RemoteEntry>;
  remoteById: Map<string, RemoteEntry>;
} {
  const remoteByPath = new Map<string, RemoteEntry>();
  const remoteById = new Map<string, RemoteEntry>();
  for (const entry of remoteEntries) {
    const cleanPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPath || isExcludedPath(cleanPath)) continue;
    remoteByPath.set(cleanPath, entry);
    if (entry.id) remoteById.set(entry.id, entry);
  }
  return { remoteByPath, remoteById };
}

async function reconcileDiskEntry(
  entry: DiskEntry,
  diskByPath: Map<string, DiskEntry>,
  remoteByPath: Map<string, RemoteEntry>,
  remoteById: Map<string, RemoteEntry>,
  renamedFrom: Set<string>,
  opts: BootDiscoveryOptions,
): Promise<void> {
  if (entry.type === 'dir') return;
  if (entry.placeholderKnown === false || entry.isPlaceholder === true) return;
  const prev = opts.journal.get(entry.path);
  if (entry.hydrated === false) {
    await processPinChange(entry, prev, opts.onPinChange);
    return;
  }
  const movedFrom = !prev && entry.localFileId ? opts.journal.findByLocalFileId(entry.localFileId) : undefined;
  if (movedFrom && !diskByPath.has(movedFrom.path)) {
    renamedFrom.add(movedFrom.path);
    await opts.onLocalRename(movedFrom.path, entry.path);
    await processPinChange(entry, movedFrom, opts.onPinChange);
    return;
  }
  if (!prev) {
    const matchedRemote = remoteByPath.get(entry.path)
      ?? (entry.localFileId ? remoteById.get(entry.localFileId) : undefined);
    if (matchedRemote) {
      await processPinChange(entry, undefined, opts.onPinChange);
      return;
    }
    await opts.onLocalCreate(entry.path);
    await processPinChange(entry, undefined, opts.onPinChange);
    return;
  }
  if (entry.mtimeMs !== prev.localMtimeMs || entry.size !== prev.size) {
    await opts.onLocalEdit(entry.path);
  }
  await processPinChange(entry, prev, opts.onPinChange);
}

async function runThreeWayWalk(opts: BootDiscoveryOptions): Promise<void> {
  const { diskByPath, diskById } = indexDiskEntries(opts.diskEntries);
  const { remoteByPath, remoteById } = indexRemoteEntries(opts.remoteEntries);
  const renamedFrom = new Set<string>();

  for (const entry of diskByPath.values()) {
    await reconcileDiskEntry(entry, diskByPath, remoteByPath, remoteById, renamedFrom, opts);
  }

  const journalEntries = opts.journal.list();
  const deleteCandidates: string[] = [];
  for (const entry of journalEntries) {
    if (renamedFrom.has(entry.path)) continue;
    if (diskByPath.has(entry.path)) continue;
    if (entry.localFileId && diskById.has(entry.localFileId)) continue;
    deleteCandidates.push(entry.path);
  }
  if (deleteCandidates.length === 0) return;

  if (opts.diskScanComplete === false) {
    const sample = deleteCandidates.slice(0, 5).join(', ');
    opts.log?.(`[cfapi] Boot discovery parcial: bloqueando ${deleteCandidates.length} deleção(ões) local(is) (amostra: ${sample}).`);
    return;
  }

  const maxDeletes = opts.maxBootDeletes ?? DEFAULT_MAX_BOOT_DELETES;
  const maxRatio = opts.maxBootDeleteRatio ?? DEFAULT_MAX_BOOT_DELETE_RATIO;
  const ratio = journalEntries.length > 0 ? deleteCandidates.length / journalEntries.length : 0;
  if (deleteCandidates.length > maxDeletes || ratio > maxRatio) {
    const sample = deleteCandidates.slice(0, 5).join(', ');
    opts.log?.(`[cfapi] Circuit-breaker de boot discovery acionado: bloqueando ${deleteCandidates.length}/${journalEntries.length} deleção(ões) (${(ratio * 100).toFixed(1)}%, amostra: ${sample}).`);
    return;
  }

  for (const relPath of deleteCandidates) {
    opts.log?.(`[cfapi] Boot discovery emitindo onLocalDelete: ${relPath}`);
    await opts.onLocalDelete(relPath);
  }
}

async function safeQueryUsn(usnSource: UsnSource): Promise<{ journalId: string; nextUsn: number } | null> {
  try {
    return await usnSource.queryUsnJournal();
  } catch {
    return null;
  }
}

async function safeReadUsn(
  usnSource: UsnSource,
  journalId: string,
  lastUsn: number,
): Promise<{ wrapped: boolean; nextUsn: number; changes: UsnChange[] } | null> {
  try {
    return await usnSource.readUsnChanges(journalId, lastUsn);
  } catch {
    return null;
  }
}

async function tryUsnDiscovery(opts: BootDiscoveryOptions): Promise<boolean> {
  const journalId = opts.journal.journalId;
  if (!opts.usnSource || !journalId) return false;
  const info = await safeQueryUsn(opts.usnSource);
  if (!info || info.journalId !== journalId) return false;
  const result = await safeReadUsn(opts.usnSource, journalId, opts.journal.lastUsn);
  if (!result || result.wrapped) return false;
  await applyUsnChanges(result.changes, opts);
  opts.journal.setJournalMeta(journalId, result.nextUsn);
  await opts.journal.save();
  return true;
}

export async function runBootDiscovery(opts: BootDiscoveryOptions): Promise<void> {
  if (await tryUsnDiscovery(opts)) return;
  await runThreeWayWalk(opts);
  if (opts.usnSource) {
    const info = await safeQueryUsn(opts.usnSource);
    if (info) opts.journal.setJournalMeta(info.journalId, info.nextUsn);
  }
  await opts.journal.save();
}
