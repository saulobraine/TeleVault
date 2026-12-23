'use strict';
// Runtime telemetry and visible transfer activity collector.
import fs = require('node:fs');
import fsp = require('node:fs/promises');
import path = require('node:path');
import os = require('node:os');
import crypto = require('node:crypto');
import brand = require('../brand');
import * as cryptoMod from '../crypto';
import { countVfsMetaDirtyAsync } from '../mount';
import type { IndexStore, IndexNode } from '../index-store';
import type { DriveServer, PartProgressState, TransferTracker } from '../webdav';
import type { TelegramStorage, Tuning } from '../telegram';
import type { ThumbnailGenerator } from '../thumbnails';

const DC_LABELS: Record<number, string> = {
  1: 'DC1 Miami',
  2: 'DC2 Amsterdam',
  3: 'DC3 Miami',
  4: 'DC4 Amsterdam',
  5: 'DC5 Singapura',
};

const CATEGORY_EXTS: Record<string, Set<string>> = {
  fotos: new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.tiff', '.tif', '.svg', '.raw', '.ico']),
  videos: new Set(['.mp4', '.mkv', '.mov', '.avi', '.wmv', '.webm', '.m4v', '.3gp', '.flv', '.ts']),
  audio: new Set(['.mp3', '.m4a', '.flac', '.wav', '.ogg', '.opus', '.aac', '.wma', '.alac']),
  docs: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf', '.odt', '.ods', '.odp', '.epub', '.json', '.xml', '.yaml', '.yml']),
  binarios: new Set(['.exe', '.dll', '.msi', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso', '.apk', '.bin', '.img', '.sys', '.so', '.dylib']),
};

function formatDcLabel(dcId: number): string {
  if (!Number.isInteger(dcId) || dcId <= 0) return '—';
  return DC_LABELS[dcId] || `DC${dcId}`;
}

export { formatDcLabel };

function classifyFileCategory(filePath: string): string {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  for (const [cat, set] of Object.entries(CATEGORY_EXTS)) {
    if (set.has(ext)) return cat;
  }
  return 'outros';
}

export { classifyFileCategory };

async function readFileSizeSafe(filePath: string): Promise<number> {
  try {
    const st = await fsp.stat(filePath);
    return st.size;
  } catch {
    return 0;
  }
}

async function safeDirSize(dir: string, maxEntries = 2000): Promise<number> {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); }
    catch { continue; }
    for (const ent of entries) {
      if (++seen > maxEntries) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) { stack.push(full); continue; }
      if (ent.isFile()) total += await readFileSizeSafe(full);
    }
  }
  return total;
}

async function readDiskStatsAsync(cacheDir: string, dataDir: string): Promise<{ cacheFreeBytes: number | null; cacheTotalBytes: number | null }> {
  try {
    let target = dataDir;
    try {
      await fsp.access(cacheDir);
      target = cacheDir;
    } catch {
      target = dataDir;
    }
    const st = await fsp.statfs(target);
    return {
      cacheFreeBytes: Number(st.bavail) * Number(st.bsize),
      cacheTotalBytes: Number(st.blocks) * Number(st.bsize),
    };
  } catch {
    return { cacheFreeBytes: null, cacheTotalBytes: null };
  }
}

function summarizeIndex(index: Pick<IndexStore, 'allNodes'>): { categories: Record<string, number>; maxFolderDepth: number; indexItemsCount: number } {
  const categories: Record<string, number> = { fotos: 0, videos: 0, audio: 0, docs: 0, binarios: 0, outros: 0 };
  let maxFolderDepth = 0;
  let indexItemsCount = 0;
  for (const node of index.allNodes()) {
    if (node.type === 'file') {
      indexItemsCount++;
      categories[classifyFileCategory(node.path)]++;
      continue;
    }
    if (node.type !== 'dir') continue;
    if (node.path !== '/') indexItemsCount++;
    const depth = node.path === '/' ? 0 : node.path.split('/').filter(Boolean).length;
    if (depth > maxFolderDepth) maxFolderDepth = depth;
  }
  return { categories, maxFolderDepth, indexItemsCount };
}

interface ActiveItem {
  type?: string;
  name?: string;
  done?: number;
  total?: number;
  started?: number;
  speedBps?: number;
  _changedAt?: number;
  paused?: boolean;
  manualPaused?: boolean;
  connectivityPaused?: boolean;
  queued?: boolean;
  phase?: string;
  id?: string;
  path?: string;
  botName?: string;
  error?: string;
  partsState?: PartProgressState[];
}

function summarizeTransfers(webdavServer: { active?: Map<string, ActiveItem>; activity?: ActiveItem[]; _uploadQueue?: unknown[]; uploads?: { pausedCount?: number } } | null | undefined): { transferSpeedBps: number; activeUploads: number; queuedUploads: number } {
  let transferSpeedBps = 0;
  let activeUploads = 0;
  const activeItems = webdavServer?.active
    ? webdavServer.active.values()
    : (Array.isArray(webdavServer?.activity) ? webdavServer.activity : []);
  const now = Date.now();
  for (const item of activeItems) {
    if (!item || (item.type !== 'enviando' && item.type !== 'baixando')) continue;
    const isPrepOrEncrypting = item.type === 'enviando'
      && (item.phase === 'recebendo' || item.phase === 'aguardando-cripto');
    const stalled = item._changedAt && (now - (item._changedAt as number) > 3000);
    transferSpeedBps += (stalled || isPrepOrEncrypting) ? 0 : (item.speedBps as number || 0);
    if (item.type === 'enviando' && !item.queued) activeUploads++;
  }
  // Redesign: sends queue in the paused FIFO (post-encryption), not the old
  // slot queue; also count trackers still waiting for a crypto license
  // (phase aguardando-cripto, type enviando, never queued-flagged) so
  // queuedUploads == admitted PUTs - active sends at every instant.
  const legacyQueue = Array.isArray(webdavServer?._uploadQueue) ? webdavServer._uploadQueue.length : 0;
  const pausedQueue = Number(webdavServer?.uploads?.pausedCount) || 0;
  let cryptoWaiting = 0;
  const itemsNow = webdavServer?.active ? webdavServer.active.values() : [];
  for (const item of itemsNow) {
    if (item && item.type === 'enviando' && item.phase === 'aguardando-cripto') cryptoWaiting++;
  }
  const queuedUploads = Math.max(legacyQueue, pausedQueue + cryptoWaiting);
  return { transferSpeedBps: Math.round(transferSpeedBps), activeUploads, queuedUploads };
}

export interface VisibleActivityItem {
  id: string;
  type: string;
  name: string;
  path: string;
  done: number;
  total: number;
  started: number;
  speedBps: number;
  paused?: boolean;
  manualPaused?: boolean;
  connectivityPaused?: boolean;
  queued?: boolean;
  /** Fase do tracker (ex.: 'aguardando-cripto'/'recebendo'): a fase 1 roda com
   * type='enviando', então só phase distingue criptografia de envio p/ UI. */
  phase?: string;
  /** H6: item ativo (enviando/baixando, !queued, !paused) sem progresso há >3s. Distingue stall real de idle. */
  stalled?: boolean;
  botName?: string;
  error?: string;
  partsState?: PartProgressState[];
}

export function projectVisibleActivity(
  server: { active?: Map<string, ActiveItem> } | null | undefined,
  miniaturas: ThumbnailGenerator | null | undefined,
): VisibleActivityItem[] {
  if (!server) return [];
  const currentThumb = miniaturas?.atual ? String(miniaturas.atual).split('/').pop() : null;
  return [...(server.active?.values() || [])]
    .filter((a) => a.type !== 'baixando' || (a.name !== currentThumb && (a.done as number || 0) >= 8 * 1024 * 1024))
    .map((a) => {
      const projected: VisibleActivityItem = {
        id: a.id || '',
        type: a.type || '',
        name: a.name || '',
        path: a.path || '',
        done: a.done as number || 0,
        total: a.total as number || 0,
        started: a.started as number || 0,
        speedBps: a.speedBps as number || 0,
      };
      if (typeof a.paused === 'boolean') projected.paused = a.paused;
      if (typeof a.manualPaused === 'boolean') projected.manualPaused = a.manualPaused;
      if (typeof a.connectivityPaused === 'boolean') projected.connectivityPaused = a.connectivityPaused;
      if (typeof a.queued === 'boolean') projected.queued = a.queued;
      if (a.phase) projected.phase = a.phase;
      // H6: stall real = ativo sem progresso há >3s (mesma janela do
      // tickActivity que zera speedBps). Pausado/fila são idle intencional.
      const isStalled = (a.type === 'enviando' || a.type === 'baixando')
        && !a.queued && !a.paused && !a.manualPaused
        && typeof a._changedAt === 'number' && Date.now() - a._changedAt > 3000;
      if (isStalled) projected.stalled = true;
      if (a.botName) projected.botName = a.botName;
      if (a.error) projected.error = a.error;
      if (Array.isArray(a.partsState)) {
        projected.partsState = a.partsState.map((part) => ({ ...part }));
      }
      return projected;
    });
}

export interface TelemetrySnapshot {
  ramBytes: number;
  heapUsedBytes: number;
  cacheFreeBytes: number | null;
  cacheTotalBytes: number | null;
  cacheUsedBytes: number;
  cacheMaxBytes: number;
  blockSizeBytes: number;
  categories: Record<string, number>;
  maxFolderDepth: number;
  indexItemsCount: number;
  dcId: number | null;
  dcLabel: string;
  pingMs: number | null;
  clientId: string;
  transferSpeedBps: number;
  pendingSyncCount: number;
  queuedUploads: number;
  sessionStartedAt: number;
}

export interface TelemetryCollectorOptions {
  dataDir: string;
  cacheDir: string;
  cacheSizeGB?: number;
  index: Pick<IndexStore, 'allNodes'>;
  status: string;
  tg: TelegramStorage | null;
  webdavServer: { active?: Map<string, ActiveItem>; activity?: ActiveItem[]; _uploadQueue?: unknown[] } | null;
  isStopping: () => boolean;
  onChange: () => void;
  isNativeMode?: boolean;
  nativePendingOps?: number;
  isVfsDraining?: boolean;
  vfsDrainingCount?: number | null;
  vfsDrainingCleaned?: number;
}

export class TelemetryCollector {
  sessionStartedAt: number;
  clientId: string;
  private _cacheDirBytes: number;
  private _cacheDirScanAt: number;
  private _cacheDirScanning: boolean;
  private _cacheFreeBytes: number | null;
  private _cacheTotalBytes: number | null;
  private _diskStatsScanAt: number;
  private _diskStatsScanning: boolean;
  private _pendingVfsCount: number;
  private _pendingVfsScanAt: number;
  private _pendingVfsScanning: boolean;
  private _lastDrainerCleaned: number;
  private _pendingVfsRevalidatedAfterDrain: boolean;

  constructor() {
    this.sessionStartedAt = Date.now();
    this.clientId = `TV-WIN-${crypto.createHash('sha256').update(`${os.hostname()}:${brand.appName}`).digest('hex').slice(0, 4).toUpperCase()}`;
    this._cacheDirBytes = 0;
    this._cacheDirScanAt = 0;
    this._cacheDirScanning = false;
    this._cacheFreeBytes = null;
    this._cacheTotalBytes = null;
    this._diskStatsScanAt = 0;
    this._diskStatsScanning = false;
    this._pendingVfsCount = 0;
    this._pendingVfsScanAt = 0;
    this._pendingVfsScanning = false;
    this._lastDrainerCleaned = 0;
    this._pendingVfsRevalidatedAfterDrain = false;
  }

  private _refreshDiskStats(cacheDir: string, dataDir: string, isStopping: () => boolean): void {
    const now = Date.now();
    if (this._diskStatsScanning || isStopping() || now - this._diskStatsScanAt < 15000) return;
    this._diskStatsScanning = true;
    this._diskStatsScanAt = now;
    readDiskStatsAsync(cacheDir, dataDir)
      .then((stats) => {
        this._cacheFreeBytes = stats.cacheFreeBytes;
        this._cacheTotalBytes = stats.cacheTotalBytes;
      })
      .catch(() => {})
      .finally(() => { this._diskStatsScanning = false; });
  }

  private _refreshCacheDirSize(cacheDir: string): void {
    const now = Date.now();
    if (this._cacheDirScanning || now - this._cacheDirScanAt < 15000) return;
    this._cacheDirScanning = true;
    this._cacheDirScanAt = now;
    safeDirSize(cacheDir)
      .then((bytes) => { this._cacheDirBytes = bytes; })
      .catch(() => {})
      .finally(() => { this._cacheDirScanning = false; });
  }

  private _applyDrainerCleanedDelta(vfsDrainingCleaned?: number): void {
    if (typeof vfsDrainingCleaned !== 'number') return;
    if (vfsDrainingCleaned > this._lastDrainerCleaned) {
      const delta = vfsDrainingCleaned - this._lastDrainerCleaned;
      this._pendingVfsCount = Math.max(0, this._pendingVfsCount - delta);
      this._lastDrainerCleaned = vfsDrainingCleaned;
      return;
    }
    if (vfsDrainingCleaned < this._lastDrainerCleaned) {
      this._lastDrainerCleaned = vfsDrainingCleaned;
    }
  }

  private _refreshPendingSyncCount(
    cacheDir: string,
    isStopping: () => boolean,
    onChange: () => void,
    isVfsDraining?: boolean,
    vfsDrainingCount?: number | null,
    vfsDrainingCleaned?: number,
  ): void {
    this._applyDrainerCleanedDelta(vfsDrainingCleaned);
    if (isVfsDraining) this._pendingVfsRevalidatedAfterDrain = false;

    const forcePostDrainRevalidate = !isVfsDraining
      && vfsDrainingCount === 0
      && this._lastDrainerCleaned > 0
      && !this._pendingVfsRevalidatedAfterDrain;
    const now = Date.now();
    if (this._pendingVfsScanning || isStopping()) return;
    if (!forcePostDrainRevalidate && now - this._pendingVfsScanAt < 30_000) return;

    if (forcePostDrainRevalidate) this._pendingVfsRevalidatedAfterDrain = true;
    this._pendingVfsScanning = true;
    this._pendingVfsScanAt = now;
    const cleanedAtStart = this._lastDrainerCleaned;
    const vfsMetaDir = path.join(cacheDir, 'vfsMeta');
    countVfsMetaDirtyAsync(vfsMetaDir, { isCancelled: isStopping })
      .then((count) => {
        const cleanedDuringScan = Math.max(0, this._lastDrainerCleaned - cleanedAtStart);
        const adjusted = Math.max(0, count - cleanedDuringScan);
        const prev = this._pendingVfsCount;
        this._pendingVfsCount = adjusted;
        this._pendingVfsScanAt = Date.now();
        if (adjusted !== prev && !isStopping()) onChange();
      })
      .catch(() => {})
      .finally(() => { this._pendingVfsScanning = false; });
  }

  collect(options: TelemetryCollectorOptions): TelemetrySnapshot {
    const {
      dataDir,
      cacheDir,
      cacheSizeGB,
      index,
      status,
      tg,
      webdavServer,
      isStopping,
      onChange,
      nativePendingOps,
      isVfsDraining,
      vfsDrainingCount,
      vfsDrainingCleaned,
    } = options;
    const mem = process.memoryUsage();
    this._refreshDiskStats(cacheDir, dataDir, isStopping);
    const cacheFreeBytes = this._cacheFreeBytes;
    const cacheTotalBytes = this._cacheTotalBytes;
    this._refreshCacheDirSize(cacheDir);
    this._refreshPendingSyncCount(cacheDir, isStopping, onChange, isVfsDraining, vfsDrainingCount, vfsDrainingCleaned);

    const { categories, maxFolderDepth, indexItemsCount } = summarizeIndex(index);
    const connected = status === 'conectado' || status === 'montado';
    const rawDcId = connected && typeof tg?.getDcId === 'function' ? tg.getDcId() : null;
    const rawDcNum = Number(rawDcId);
    const dcId = Number.isInteger(rawDcNum) && rawDcNum > 0 ? rawDcNum : null;
    const pingMs = connected && typeof tg?.lastPingMs === 'number' ? tg.lastPingMs : null;

    const { transferSpeedBps, activeUploads, queuedUploads } = summarizeTransfers(webdavServer);
    const pendingSyncCount = Math.max(this._pendingVfsCount || 0, nativePendingOps ?? 0, activeUploads + queuedUploads);
    const previewsBytes = tg?.previews ? (tg.previews.info().bytes || 0) : 0;
    const dcLabel = formatDcLabel(dcId ?? 0);

    return {
      ramBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      cacheFreeBytes,
      cacheTotalBytes,
      cacheUsedBytes: previewsBytes + this._cacheDirBytes,
      cacheMaxBytes: (cacheSizeGB || 10) * 1024 * 1024 * 1024,
      blockSizeBytes: cryptoMod.ENC_BLOCK_SIZE,
      categories,
      maxFolderDepth,
      indexItemsCount,
      dcId,
      dcLabel,
      pingMs,
      clientId: this.clientId,
      transferSpeedBps,
      pendingSyncCount,
      queuedUploads,
      sessionStartedAt: this.sessionStartedAt,
    };
  }

  visibleActivity(server: { active?: Map<string, ActiveItem> } | null | undefined, miniaturas: ThumbnailGenerator | null | undefined): VisibleActivityItem[] {
    return projectVisibleActivity(server, miniaturas);
  }
}