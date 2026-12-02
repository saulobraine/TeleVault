'use strict';
// Runtime telemetry and visible transfer activity collector.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const brand = require('../brand');
const cryptoMod = require('../crypto');
const { countVfsMetaDirtyAsync } = require('../mount');

const DC_LABELS = {
  1: 'DC1 Miami',
  2: 'DC2 Amsterdam',
  3: 'DC3 Miami',
  4: 'DC4 Amsterdam',
  5: 'DC5 Singapura',
};

const CATEGORY_EXTS = {
  fotos: new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.tiff', '.tif', '.svg', '.raw', '.ico']),
  videos: new Set(['.mp4', '.mkv', '.mov', '.avi', '.wmv', '.webm', '.m4v', '.3gp', '.flv', '.ts']),
  audio: new Set(['.mp3', '.m4a', '.flac', '.wav', '.ogg', '.opus', '.aac', '.wma', '.alac']),
  docs: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf', '.odt', '.ods', '.odp', '.epub', '.json', '.xml', '.yaml', '.yml']),
  binarios: new Set(['.exe', '.dll', '.msi', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso', '.apk', '.bin', '.img', '.sys', '.so', '.dylib']),
};

function formatDcLabel(dcId) {
  if (!Number.isInteger(dcId) || dcId <= 0) return '—';
  return DC_LABELS[dcId] || `DC${dcId}`;
}

function classifyFileCategory(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  for (const [cat, set] of Object.entries(CATEGORY_EXTS)) {
    if (set.has(ext)) return cat;
  }
  return 'outros';
}

async function readFileSizeSafe(filePath) {
  try {
    const st = await fs.promises.stat(filePath);
    return st.size;
  } catch {
    return 0;
  }
}

async function safeDirSize(dir, maxEntries = 2000) {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); }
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

function readDiskStats(cacheDir, dataDir) {
  try {
    const target = fs.existsSync(cacheDir) ? cacheDir : dataDir;
    const st = fs.statfsSync(target);
    return {
      cacheFreeBytes: Number(st.bavail) * Number(st.bsize),
      cacheTotalBytes: Number(st.blocks) * Number(st.bsize),
    };
  } catch {
    return { cacheFreeBytes: null, cacheTotalBytes: null };
  }
}

function summarizeIndex(index) {
  const categories = { fotos: 0, videos: 0, audio: 0, docs: 0, binarios: 0, outros: 0 };
  let maxFolderDepth = 0;
  let indexItemsCount = 0;
  for (const node of index.nodes.values()) {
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

function summarizeTransfers(webdavServer) {
  let transferSpeedBps = 0;
  let activeUploads = 0;
  const activeItems = webdavServer?.active
    ? webdavServer.active.values()
    : (Array.isArray(webdavServer?.activity) ? webdavServer.activity : []);
  const now = Date.now();
  // Count only 'enviando' and 'baixando' so 'recebendo' doesn't double-count bytes before Telegram upload.
  for (const item of activeItems) {
    if (!item || (item.type !== 'enviando' && item.type !== 'baixando')) continue;
    const stalled = item._mudouEm && (now - item._mudouEm > 3000);
    transferSpeedBps += stalled ? 0 : (item.speedBps || 0);
    if (item.type === 'enviando') activeUploads++;
  }
  const queuedUploads = Array.isArray(webdavServer?._uploadQueue) ? webdavServer._uploadQueue.length : 0;
  return { transferSpeedBps: Math.round(transferSpeedBps), activeUploads, queuedUploads };
}

function projectVisibleActivity(server, miniaturas) {
  if (!server) return [];
  const currentThumb = miniaturas?.atual ? miniaturas.atual.split('/').pop() : null;
  // Project to plain cloneable objects; internal Track objects have a `set` method that fails IPC structured clone.
  return [...server.active.values()]
    .filter((a) => a.type !== 'baixando' || (a.name !== currentThumb && a.done >= 8 * 1024 * 1024))
    .map((a) => ({
      id: a.id,
      type: a.type,
      name: a.name,
      path: a.path || '',
      done: a.done,
      total: a.total,
      started: a.started,
      speedBps: a.speedBps,
    }));
}

class TelemetryCollector {
  constructor() {
    this.sessionStartedAt = Date.now();
    this.clientId = `TV-WIN-${crypto.createHash('sha256').update(`${os.hostname()}:${brand.appName}`).digest('hex').slice(0, 4).toUpperCase()}`;
    this._cacheDirBytes = 0;
    this._cacheDirScanAt = 0;
    this._cacheDirScanning = false;
    this._pendingVfsCount = 0;
    this._pendingVfsScanAt = 0;
    this._pendingVfsScanning = false;
  }

  _refreshCacheDirSize(cacheDir) {
    const now = Date.now();
    if (this._cacheDirScanning || now - this._cacheDirScanAt < 15000) return;
    this._cacheDirScanning = true;
    this._cacheDirScanAt = now;
    safeDirSize(cacheDir)
      .then((bytes) => { this._cacheDirBytes = bytes; })
      .catch(() => {})
      .finally(() => { this._cacheDirScanning = false; });
  }

  _refreshPendingSyncCount(cacheDir, isStopping, onChange) {
    const now = Date.now();
    if (this._pendingVfsScanning || isStopping() || now - this._pendingVfsScanAt < 3000) return;
    this._pendingVfsScanning = true;
    this._pendingVfsScanAt = now;
    const vfsMetaDir = path.join(cacheDir, 'vfsMeta');
    countVfsMetaDirtyAsync(vfsMetaDir, { isCancelled: isStopping })
      .then((count) => {
        const prev = this._pendingVfsCount;
        this._pendingVfsCount = count;
        this._pendingVfsScanAt = Date.now();
        if (count !== prev && !isStopping()) onChange();
      })
      .catch(() => {})
      .finally(() => { this._pendingVfsScanning = false; });
  }

  collect({ dataDir, cacheDir, cacheSizeGB, index, status, tg, webdavServer, isStopping, onChange }) {
    const mem = process.memoryUsage();
    const { cacheFreeBytes, cacheTotalBytes } = readDiskStats(cacheDir, dataDir);
    this._refreshCacheDirSize(cacheDir);
    this._refreshPendingSyncCount(cacheDir, isStopping, onChange);

    const { categories, maxFolderDepth, indexItemsCount } = summarizeIndex(index);
    const connected = status === 'conectado' || status === 'montado';
    const rawDcId = connected && typeof tg?.getDcId === 'function' ? tg.getDcId() : null;
    const dcId = Number.isInteger(rawDcId) && rawDcId > 0 ? rawDcId : null;
    const pingMs = connected && typeof tg?.lastPingMs === 'number' ? tg.lastPingMs : null;

    const { transferSpeedBps, activeUploads, queuedUploads } = summarizeTransfers(webdavServer);
    const pendingSyncCount = Math.max(this._pendingVfsCount || 0, activeUploads + queuedUploads);
    const previewsBytes = tg?.previas ? (tg.previas.info().bytes || 0) : 0;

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
      dcLabel: formatDcLabel(dcId),
      pingMs,
      clientId: this.clientId,
      transferSpeedBps,
      pendingSyncCount,
      queuedUploads,
      sessionStartedAt: this.sessionStartedAt,
    };
  }

  visibleActivity(server, miniaturas) {
    return projectVisibleActivity(server, miniaturas);
  }
}

module.exports = { TelemetryCollector, projectVisibleActivity, formatDcLabel, classifyFileCategory, safeDirSize };
