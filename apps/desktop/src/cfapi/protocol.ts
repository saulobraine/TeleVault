import fs = require('fs');
import path = require('path');
import type { IndexStore as TypedIndexStore, IndexNode } from '../index-store/index-store';
import type { TelegramStorage } from '../telegram';
import type { DriveServer } from '../webdav/server';
import { PART_PLAIN_MAX } from '../webdav/constants';

export function resolvePackagedResourcePath(rel: string, baseDir: string): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packaged = resourcesPath ? path.join(resourcesPath, rel) : null;
  const candidates = [packaged, path.join(baseDir, '..', rel)];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface FetchPlaceholderEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  creationTimeMs: number;
}

export type CfApiSidecarEvent =
  | { event: 'fileClosed'; path: string; modified?: boolean; deleted?: boolean }
  | { event: 'dehydrateCompleted'; path: string }
  | { event: 'deleteCompleted'; path: string; isDir?: boolean }
  | { event: 'renameCompleted'; fromPath: string; path: string; isDir?: boolean }
  | { event: 'hydrationProgress'; path: string; bytesDone: number; bytesTotal: number }
  | { event: 'hydrationError'; path: string; error: string; code?: string };

export interface CfApiConfig {
  syncRootPath: string;
  /** Explicit temporary sidecar build used only by startReadOnly; normal start ignores this. */
  readOnlySidecarPath?: string;
  driveServer: DriveServer;
  telegramStorage: TelegramStorage;
  indexStore: TypedIndexStore;
  log: (...args: unknown[]) => void;
  onProgress?: (event: CfApiProgressEvent) => void;
  onStatus?: (event: CfApiStatusEvent) => void;
  onEvent?: (event: CfApiSidecarEvent) => void;
  onFileClosed?: (event: Extract<CfApiSidecarEvent, { event: 'fileClosed' }>) => void;
  onDehydrateCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'dehydrateCompleted' }>) => void;
  onDeleteCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'deleteCompleted' }>) => void;
  onRenameCompleted?: (event: Extract<CfApiSidecarEvent, { event: 'renameCompleted' }>) => void;
  onHydrationProgress?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationProgress' }>) => void;
  onHydrationError?: (event: Extract<CfApiSidecarEvent, { event: 'hydrationError' }>) => void;
  /**
   * Registry shared with the SyncRoot watcher. Converting a loose file into a
   * placeholder changes its attributes, which the watcher would otherwise read
   * as a local create and re-upload on every boot.
   */
  suppressedPaths?: { suppress(relPath: string): void };
}

export interface CfApiProgressEvent {
  type: 'hydrate' | 'dehydrate' | 'pin' | 'unpin';
  path: string;
  bytesDone: number;
  bytesTotal: number;
}

export interface CfApiStatusEvent {
  path: string;
  state: 'pinned' | 'hydrated' | 'dehydrated' | 'error';
  message?: string;
}

export interface PlaceholderInfo {
  path: string;
  isDir?: boolean;
  size: number;
  encSize: number;
  fileId: string;
  partIndex: number;
  chunkSize: number; // 20 MiB / 100 MiB / legacy 1.8 GB
  isPartial: boolean;
  blockIndex: number;
  mtimeMs?: number;
  creationTimeMs?: number;
}

export function normalizeIndexDir(rawDir: unknown): string {
  const cleaned = typeof rawDir === 'string'
    ? rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    : '';
  return cleaned ? `/${cleaned}` : '/';
}

/** Case-insensitive Windows wildcard matcher supporting `*` and `?`. */
export function matchesWildcardPattern(name: string, pattern: unknown): boolean {
  const trimmed = typeof pattern === 'string' ? pattern.trim() : '';
  if (!trimmed || trimmed === '*') return true;
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexSource = `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
  return new RegExp(regexSource, 'i').test(name);
}

function resolveNodeSize(node: IndexNode): number {
  if (node.type === 'dir') return 0;
  if (typeof node.size === 'number' && Number.isFinite(node.size)) return node.size;
  return (node.parts ?? []).reduce((sum, part) => sum + (part.size ?? 0), 0);
}

/**
 * Classifies one indexed file against what is on disk.
 *
 * - `absent`:     not on disk; a normal placeholder must be created.
 * - `placeholder`: already a CFAPI placeholder; nothing to do.
 * - `loose`:      on disk as an ordinary file but the index already lists it.
 *                 It must be CONVERTED, never overwritten, or its Explorer
 *                 status icon can never be correct.
 */
export type DiskPlaceholderState = 'absent' | 'placeholder' | 'loose';

/**
 * Build a file's placeholder, or report that the on-disk copy needs converting.
 *
 * `exists` and `isPlaceholder` are injected so the decision is testable without
 * a Windows mount. A file absent from the index never reaches this function, so
 * a genuinely new local file is never converted by mistake.
 */
export function classifyDiskPlaceholder(
  ph: PlaceholderInfo,
  exists: (relPath: string) => boolean,
  isPlaceholder: (relPath: string) => boolean,
): DiskPlaceholderState {
  if (ph.isDir) return 'absent';
  if (!exists(ph.path)) return 'absent';
  return isPlaceholder(ph.path) ? 'placeholder' : 'loose';
}

export function toConvertPlaceholderCommand(ph: PlaceholderInfo): Record<string, unknown> {
  return { action: 'convertFileToPlaceholder', path: ph.path };
}

export function toFetchPlaceholderEntry(node: IndexNode): FetchPlaceholderEntry {
  const name = node.path.split('/').filter(Boolean).pop() ?? '';
  const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) ? node.mtime : 0;
  const creationTimeMs = typeof node.ctime === 'number' && Number.isFinite(node.ctime) ? node.ctime : mtimeMs;
  return {
    name,
    isDir: node.type === 'dir',
    size: resolveNodeSize(node),
    mtimeMs,
    creationTimeMs,
  };
}

function readStringField(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

function readNumberField(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

export function parseSidecarEvent(raw: Record<string, unknown>): CfApiSidecarEvent | null {
  const kind = typeof raw.event === 'string' ? raw.event : (typeof raw.type === 'string' ? raw.type : '');
  if (!kind) return null;
  if (kind === 'fileClosed') {
    return {
      event: 'fileClosed',
      path: readStringField(raw, ['path']),
      modified: raw.modified !== false,
      deleted: raw.deleted === true,
    };
  }
  if (kind === 'dehydrateCompleted') {
    return { event: 'dehydrateCompleted', path: readStringField(raw, ['path']) };
  }
  if (kind === 'deleteCompleted') {
    const base: Extract<CfApiSidecarEvent, { event: 'deleteCompleted' }> = {
      event: 'deleteCompleted',
      path: readStringField(raw, ['path']),
    };
    if (typeof raw.isDir === 'boolean') base.isDir = raw.isDir;
    return base;
  }
  if (kind === 'renameCompleted') {
    const base: Extract<CfApiSidecarEvent, { event: 'renameCompleted' }> = {
      event: 'renameCompleted',
      fromPath: readStringField(raw, ['fromPath', 'oldPath', 'from']),
      path: readStringField(raw, ['path', 'newPath', 'to']),
    };
    if (typeof raw.isDir === 'boolean') base.isDir = raw.isDir;
    return base;
  }
  if (kind === 'hydrationProgress') {
    return {
      event: 'hydrationProgress',
      path: readStringField(raw, ['path']),
      bytesDone: readNumberField(raw, ['bytesDone', 'completedBytes']),
      bytesTotal: readNumberField(raw, ['bytesTotal', 'totalBytes']),
    };
  }
  if (kind === 'hydrationError') {
    const base: Extract<CfApiSidecarEvent, { event: 'hydrationError' }> = {
      event: 'hydrationError',
      path: readStringField(raw, ['path']),
      error: readStringField(raw, ['error', 'message']) || 'Erro de hidratação',
    };
    if (typeof raw.code === 'string') base.code = raw.code;
    return base;
  }
  return null;
}

function determineChunkSizes(fileSize: number): { headChunk: number; bodyChunk: number; tailChunk: number; legacyThreshold: number } {
  // ponytail: derived, never hardcoded — PART_PLAIN_MAX is 1800 * PLAIN_BLOCK_SIZE
  // (1,887,386,400 B), not 1800 MiB (1,887,436,800 B); the 50,400 B delta flipped
  // the isPartial branch for files in between.
  const legacyThreshold = PART_PLAIN_MAX;
  if (fileSize <= legacyThreshold) {
    return { headChunk: fileSize, bodyChunk: 0, tailChunk: 0, legacyThreshold };
  }
  return {
    headChunk: 20 * 1024 * 1024,
    bodyChunk: 100 * 1024 * 1024,
    tailChunk: 20 * 1024 * 1024,
    legacyThreshold,
  };
}

function toTopLevelPlaceholder(node: IndexNode): PlaceholderInfo | null {
  const relativePath = node.path.replace(/^[\\/]+/, '');
  if (!relativePath) return null;
  const mtimeMs = typeof node.mtime === 'number' && Number.isFinite(node.mtime) ? node.mtime : 0;
  const creationTimeMs = typeof node.ctime === 'number' && Number.isFinite(node.ctime) ? node.ctime : mtimeMs;
  if (node.type === 'dir') {
    return {
      path: relativePath,
      isDir: true,
      size: 0,
      encSize: 0,
      fileId: node.path,
      partIndex: 0,
      chunkSize: 0,
      isPartial: false,
      blockIndex: 0,
      mtimeMs,
      creationTimeMs,
    };
  }
  if (!node.parts?.length) return null;
  const size = node.size || node.parts.reduce((sum, part) => sum + (part.size || 0), 0);
  const encSize = node.parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
  const policy = determineChunkSizes(size);
  return {
    path: relativePath,
    isDir: false,
    size,
    encSize,
    fileId: node.fileId ?? node.path,
    partIndex: 0,
    chunkSize: policy.bodyChunk || size,
    isPartial: size > policy.legacyThreshold,
    blockIndex: 0,
    mtimeMs,
    creationTimeMs,
  };
}

export function toCreatePlaceholderCommand(ph: PlaceholderInfo): Record<string, unknown> {
  return {
    action: 'createPlaceholder',
    path: ph.path,
    isDir: Boolean(ph.isDir),
    fileId: ph.fileId,
    partIndex: ph.partIndex,
    blockIndex: ph.blockIndex,
    size: ph.size,
    encSize: ph.encSize,
    chunkSize: ph.chunkSize,
    mtimeMs: ph.mtimeMs ?? 0,
    creationTimeMs: ph.creationTimeMs ?? 0,
  };
}

/**
 * Build placeholders for the WHOLE tree, parents before children.
 *
 * Only the root used to be enumerated, so the 8 top-level entries got
 * placeholders and the other ~14k nodes stayed invisible: Windows only asks for
 * fetchPlaceholders inside a directory it already recognises as a placeholder,
 * so a directory without one never gets populated.
 *
 * Depth-first, level by level, keeps parents ahead of their children. Files are
 * skipped when they carry no parts (nothing to hydrate) — their parent directory
 * placeholder is still emitted, so the folder shows up in Explorer.
 */
export function buildPlaceholdersFromIndex(indexStore: TypedIndexStore): PlaceholderInfo[] {
  const result: PlaceholderInfo[] = [];
  const visited = new Set<string>();
  const walk = (dirPath: string): void => {
    const key = dirPath.replace(/[\\/]+$/, '') || '/';
    if (visited.has(key)) return;
    visited.add(key);
    for (const node of indexStore.list(key)) {
      if (node.type === 'dir') {
        // Emit the directory first, then descend: parents before children.
        const placeholder = toTopLevelPlaceholder(node);
        if (placeholder) result.push(placeholder);
        walk(node.path);
        continue;
      }
      const placeholder = toTopLevelPlaceholder(node);
      if (placeholder) result.push(placeholder);
    }
  };
  walk('/');
  return result;
}

export interface DirectorySnapshotPayload {
  directories: Record<string, FetchPlaceholderEntry[]>;
  directoryCount: number;
  entryCount: number;
}

/**
 * Builds a complete directory-keyed listing snapshot for the CFAPI sidecar's
 * in-memory cache so `fetchPlaceholders` never stalls behind Node uploads.
 * Root is keyed as `""`; nested folders use forward slashes without leading/trailing `/`.
 */
export function buildDirectorySnapshotFromIndex(indexStore: TypedIndexStore): DirectorySnapshotPayload {
  const directories: Record<string, FetchPlaceholderEntry[]> = {};
  const visited = new Set<string>();
  let entryCount = 0;

  const walk = (dirPath: string): void => {
    const key = dirPath.replace(/[\\/]+$/, '') || '/';
    if (visited.has(key)) return;
    visited.add(key);

    const relKey = key === '/' ? '' : key.replace(/^\/+/, '');
    const entries: FetchPlaceholderEntry[] = [];
    const nodes = indexStore.list(key);
    for (const node of nodes) {
      const entry = toFetchPlaceholderEntry(node);
      if (entry.name.length > 0) entries.push(entry);
    }
    directories[relKey] = entries;
    entryCount += entries.length;

    for (const node of nodes) {
      if (node.type === 'dir') walk(node.path);
    }
  };

  walk('/');
  return {
    directories,
    directoryCount: Object.keys(directories).length,
    entryCount,
  };
}

/**
 * Builds an incremental directory patch containing only the requested dirty
 * directories so upload bursts send ~1 KB instead of the full tree snapshot.
 */
export function buildIncrementalDirectoryPatch(
  indexStore: TypedIndexStore,
  dirtyDirs: Iterable<string>,
): DirectorySnapshotPayload {
  const directories: Record<string, FetchPlaceholderEntry[]> = {};
  let entryCount = 0;
  for (const rawDir of dirtyDirs) {
    const relKey = rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const storeKey = relKey ? `/${relKey}` : '/';
    const entries: FetchPlaceholderEntry[] = [];
    for (const node of indexStore.list(storeKey)) {
      const entry = toFetchPlaceholderEntry(node);
      if (entry.name.length > 0) entries.push(entry);
    }
    directories[relKey] = entries;
    entryCount += entries.length;
  }
  return {
    directories,
    directoryCount: Object.keys(directories).length,
    entryCount,
  };
}
