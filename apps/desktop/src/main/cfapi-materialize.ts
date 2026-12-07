import * as fsp from 'node:fs/promises';
import * as path from 'path';
import { Worker } from 'node:worker_threads';
import type { RawDiskEntry } from './cfapi-disk-scan-worker';
import type { DiskEntry, RemoteEntry } from '../cfapi/discovery';
import type { PinState } from '../cfapi/sync-journal';
import type { SidecarSender } from './cfapi-helpers';

const PLACEHOLDER_INFO_BATCH = 8;

/** Runs SyncRoot disk traversal in an isolated worker thread so readdir/stat never block Electron's main thread. */
export function spawnDiskScanWorker(syncRootPath: string): Promise<RawDiskEntry[]> {
  return new Promise((resolve, reject) => {
    const workerPath = path.join(__dirname, 'cfapi-disk-scan-worker.js');
    const worker = new Worker(workerPath, { workerData: { syncRootPath } });
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    worker.once('message', (msg: { ok?: boolean; entries?: RawDiskEntry[]; error?: string }) => {
      if (msg?.ok) {
        finish(() => resolve(Array.isArray(msg.entries) ? msg.entries : []));
        return;
      }
      finish(() => reject(new Error(msg?.error || 'Disk scan worker failed')));
    });

    worker.once('error', (err) => finish(() => reject(err)));
    worker.once('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error(`Disk scan worker exited with code ${code}`)));
    });
  });
}

async function queryFilePlaceholderEntry(raw: RawDiskEntry, send: SidecarSender): Promise<DiskEntry> {
  const info = await send({ action: 'getPlaceholderInfo', path: raw.path }).catch(() => null) as {
    fileId?: string | null;
    localFileId?: string | null;
    pinState?: PinState;
    hydrated?: boolean;
  } | null;
  return {
    path: raw.path,
    type: 'file',
    size: raw.size,
    mtimeMs: raw.mtimeMs,
    localFileId: info?.fileId ?? info?.localFileId ?? null,
    pinState: info?.pinState ?? 'unspecified',
    hydrated: info?.hydrated ?? true,
  };
}

export async function scanDiskEntries(
  syncRootPath: string,
  send: SidecarSender,
  scanWorker: (root: string) => Promise<RawDiskEntry[]> = spawnDiskScanWorker,
): Promise<DiskEntry[]> {
  const rawEntries = await scanWorker(syncRootPath);
  const entries: DiskEntry[] = [];
  const fileQueue: RawDiskEntry[] = [];

  for (const raw of rawEntries) {
    if (raw.type === 'dir') {
      entries.push({ path: raw.path, type: 'dir', size: 0, mtimeMs: 0, localFileId: null, pinState: 'unspecified', hydrated: true });
      continue;
    }
    fileQueue.push(raw);
  }

  for (let i = 0; i < fileQueue.length; i += PLACEHOLDER_INFO_BATCH) {
    const batch = fileQueue.slice(i, i + PLACEHOLDER_INFO_BATCH);
    const resolved = await Promise.all(batch.map((item) => queryFilePlaceholderEntry(item, send)));
    entries.push(...resolved);
  }
  return entries;
}

export function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export interface MaterializeIndexNode {
  path: string;
  type: string;
  fileId?: string;
  size?: number;
  mtime?: number;
  ctime?: number;
  parts?: Array<{ msgId?: number; size?: number; encSize?: number }>;
}

export interface MaterializeIndexStore {
  get(indexPath: string): MaterializeIndexNode | null | undefined;
}

function buildTargetPlaceholderPayload(relPath: string, node: MaterializeIndexNode): Record<string, unknown> {
  const isDir = node.type === 'dir';
  const parts = Array.isArray(node.parts) ? node.parts : [];
  const size = isDir ? 0 : (Number(node.size) || parts.reduce((sum, part) => sum + (part.size || 0), 0));
  const encSize = isDir ? 0 : parts.reduce((sum, part) => sum + (part.encSize || part.size || 0), 0);
  const firstPart = parts[0];
  const fileId = node.fileId || (firstPart?.msgId ? String(firstPart.msgId) : `/${relPath}`);
  const mtimeMs = Number(node.mtime) || 0;
  const creationTimeMs = Number(node.ctime ?? node.mtime) || 0;
  return {
    action: 'createPlaceholder',
    path: relPath,
    isDir,
    fileId,
    partIndex: 0,
    blockIndex: 0,
    size,
    encSize,
    chunkSize: size,
    mtimeMs,
    creationTimeMs,
  };
}

function defaultExistsAsync(targetPath: string): Promise<boolean> {
  return fsp.access(targetPath).then(() => true, () => false);
}

/**
 * Ensures parent directories and the target placeholder exist on disk before
 * `hydratePlaceholder` or `dehydratePlaceholder` runs on an unexpanded subfolder item.
 */
export async function ensurePlaceholderMaterialized(
  syncRootPath: string,
  rawRelPath: string,
  indexStore: MaterializeIndexStore | null | undefined,
  sendCommand: SidecarSender,
  existsAsync: (targetPath: string) => Promise<boolean> = defaultExistsAsync,
): Promise<void> {
  const relPath = normalizeRelPath(rawRelPath);
  if (!relPath) return;
  if (await existsAsync(path.join(syncRootPath, relPath))) return;

  const segments = relPath.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const segPath = segments.slice(0, i + 1).join('/');
    if (await existsAsync(path.join(syncRootPath, segPath))) continue;
    const dirNode = indexStore?.get(`/${segPath}`);
    await sendCommand({
      action: 'createPlaceholder',
      path: segPath,
      isDir: true,
      size: 0,
      encSize: 0,
      fileId: `/${segPath}`,
      partIndex: 0,
      blockIndex: 0,
      chunkSize: 0,
      mtimeMs: Number(dirNode?.mtime) || 0,
      creationTimeMs: Number(dirNode?.ctime ?? dirNode?.mtime) || 0,
    });
  }

  const targetNode = indexStore?.get(`/${relPath}`);
  if (!targetNode) return;
  await sendCommand(buildTargetPlaceholderPayload(relPath, targetNode));
}

/** Projects IndexStore nodes into RemoteEntry records for boot discovery reconciliation. */
export function buildRemoteEntriesFromIndex(
  indexStore: { nodes?: Map<string, { path: string; type: string; fileId?: string; size?: number; mtime?: number }> } | null | undefined,
): RemoteEntry[] {
  if (!indexStore?.nodes) return [];
  const entries: RemoteEntry[] = [];
  for (const node of indexStore.nodes.values()) {
    const relPath = normalizeRelPath(node.path || '');
    if (!relPath) continue;
    entries.push({
      path: relPath,
      type: node.type === 'dir' ? 'dir' : 'file',
      id: node.fileId || node.path,
      size: Number(node.size) || 0,
      mtimeMs: Number(node.mtime) || 0,
    });
  }
  return entries;
}
