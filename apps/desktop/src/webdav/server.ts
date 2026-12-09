// Loopback WebDAV server lifecycle and request entry point.
import http = require('node:http');
import fs = require('node:fs');
import path = require('node:path');
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IndexStore, IndexPart } from '../index-store';
import { clampMaxUploads, UploadPool } from './upload-pool';
import { cleanupTempFiles as cleanupOrphanTempFiles } from './temp-files';
import { deleteOrphanParts } from './orphans';
import { createTracker } from './tracker';
import { dispatchMethod } from './router';

/** Quiet window after the last transfer before the cache is re-evaluated. */
const DEFAULT_RECLAIM_DEBOUNCE_MS = 8000;
import { isAuthorized, rawPathname, stripTokenPrefix } from './paths';
import { ERROR_STATUS_MAP } from './constants';
import type {
  DavRequest,
  DriveContext,
  DriveHooks,
  DriveServerOptions,
  ErrorLike,
  TransferControl,
  TransferEvent,
  TransferTracker,
  WebdavStorage,
} from './types';

async function handleRequest(ctx: DriveContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  ctx.lastRequestAt = Date.now();
  const stripped = stripTokenPrefix(ctx.token, rawPathname(req.url));
  if (!isAuthorized(ctx.token, req, stripped)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
    res.end();
    return;
  }
  (req as DavRequest)._urlPrefix = stripped.matched ? `/${ctx.token}` : '';
  const reqPath = stripped.path;
  res.setHeader('DAV', '1,2');
  res.setHeader('MS-Author-Via', 'DAV');
  return dispatchMethod(ctx, req, res, reqPath);
}

/**
 * Loopback WebDAV server backed by the virtual index and chunked Telegram storage.
 */
export class DriveServer implements DriveContext {
  index: IndexStore;
  hooks: DriveHooks;
  storage: WebdavStorage | null;
  tmpDir: string;
  checkpointDir: string;
  preserveReplacedParts: boolean;
  token: string | null;
  log: (...args: unknown[]) => void;
  onActivity: () => void;
  onTransferComplete: (item: TransferEvent) => void;
  getMasterKey: () => Buffer | null;
  getVaultEpoch: () => number;
  getPartSizeMib: () => number;
  active: Map<string, TransferTracker>;
  _transferControls: Map<string, TransferControl>;
  _tmpInUse: Set<string>;
  uploads: UploadPool;
  server: http.Server | null;
  port: number;
  lastRequestAt: number;
  /** Coalesced post-transfer cache reclaim (see requestCacheReclaim). */
  requestCacheReclaim?: (reason: 'upload' | 'download') => void;
  private _reclaimTimer: ReturnType<typeof setTimeout> | null;
  private _reclaimHook: ((reason: 'upload' | 'download') => void) | null;
  private _reclaimDebounceMs: number;

  constructor({
    index,
    storage,
    tmpDir,
    token,
    log,
    onActivity,
    onTransferComplete,
    hooks,
    getMasterKey,
    getVaultEpoch,
    getPartSizeMib,
    maxUploads,
    checkpointDir,
    preserveReplacedParts,
    reclaimDebounceMs,
  }: DriveServerOptions) {
    this.index = index;
    this.hooks = hooks || {};
    this.storage = storage || null;
    this.tmpDir = tmpDir;
    this.checkpointDir = checkpointDir || path.join(tmpDir, 'checkpoints');
    this.preserveReplacedParts = preserveReplacedParts === true;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.onTransferComplete = typeof onTransferComplete === 'function' ? onTransferComplete : () => {};
    this._reclaimTimer = null;
    this._reclaimHook = null;
    this._reclaimDebounceMs = Math.max(0, Number(reclaimDebounceMs) || DEFAULT_RECLAIM_DEBOUNCE_MS);
    this.requestCacheReclaim = (reason: 'upload' | 'download'): void => this._scheduleReclaim(reason);
    this.getMasterKey = typeof getMasterKey === 'function' ? getMasterKey : () => null;
    this.getVaultEpoch = typeof getVaultEpoch === 'function' ? getVaultEpoch : () => 0;
    this.getPartSizeMib = typeof getPartSizeMib === 'function' ? getPartSizeMib : () => 20;
    this.active = new Map();
    this._transferControls = new Map();
    this._tmpInUse = new Set();
    this.uploads = new UploadPool(clampMaxUploads(maxUploads), () => this.onActivity());
    this.server = null;
    this.port = 0;
    this.lastRequestAt = 0;
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  get maxUploads(): number {
    return this.uploads.maxUploads;
  }

  // Backward-compatible alias: telemetry reads the pending upload queue length directly.
  get _uploadQueue(): unknown[] {
    return this.uploads.queue;
  }

  setMaxUploads(n: unknown): number {
    return this.uploads.setLimit(clampMaxUploads(n));
  }

  cleanupTempFiles(): { arquivos: number; bytes: number } {
    return cleanupOrphanTempFiles(this.tmpDir, this._tmpInUse, this.log);
  }

  /** Registers the callback that actually reclaims cache space. */
  setCacheReclaimHook(hook: ((reason: 'upload' | 'download') => void) | null): void {
    this._reclaimHook = hook;
  }

  /**
   * Debounces the post-transfer reclaim. A 300-file batch fires hundreds of
   * completions; one evaluation after the last is enough and keeps the dehydrate
   * RPCs from competing with the transfers themselves.
   */
  private _scheduleReclaim(reason: 'upload' | 'download'): void {
    if (!this._reclaimHook) return;
    if (this._reclaimTimer) clearTimeout(this._reclaimTimer);
    this._reclaimTimer = setTimeout(() => {
      this._reclaimTimer = null;
      try {
        this._reclaimHook?.(reason);
      } catch (err) {
        // Cache housekeeping must never surface as a transfer failure.
        this.log('Falha ao liberar espaço em disco:', (err as Error).message);
      }
    }, this._reclaimDebounceMs);
    if (typeof this._reclaimTimer.unref === 'function') this._reclaimTimer.unref();
  }

  /** Drops Telegram parts no longer referenced by the index (coordinator contract). */
  _deleteOrphans(parts: IndexPart[]): Promise<void> {
    return deleteOrphanParts(this.storage!, this.index, this.log, parts);
  }

  registerTransferControl(id: string, control: TransferControl): void {
    this._transferControls.set(id, control);
  }

  pauseTransfer(id: string): boolean {
    const ctrl = this._transferControls.get(id);
    if (!ctrl || typeof ctrl.pause !== 'function') return false;
    return ctrl.pause();
  }

  resumeTransfer(id: string): boolean {
    const ctrl = this._transferControls.get(id);
    if (!ctrl || typeof ctrl.resume !== 'function') return false;
    return ctrl.resume();
  }

  cancelTransfer(id: string): boolean {
    const ctrl = this._transferControls.get(id);
    if (!ctrl || typeof ctrl.cancel !== 'function') return false;
    ctrl.cancel();
    return true;
  }

  _track(type: string, name: string, total: number, relPath = ''): TransferTracker {
    return createTracker(this.active, this.onActivity, type, name, total, relPath);
  }

  _untrack(tracker: TransferTracker): void {
    this._transferControls.delete(tracker.id);
    this.active.delete(tracker.id);
    this.onActivity();
  }

  _listenOnce(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => handleRequest(this, req, res).catch((e) => this._fail(res, e)));
      srv.requestTimeout = 0;
      srv.headersTimeout = 60000;
      srv.keepAliveTimeout = 30000;
      const onError = (err: Error): void => {
        srv.removeAllListeners();
        reject(err);
      };
      srv.once('error', onError);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', onError);
        this.server = srv;
        this.port = (srv.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  async start(preferredPort = 0): Promise<number> {
    const port = Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0;
    if (port <= 0) return this._listenOnce(0);
    try {
      return await this._listenOnce(port);
    } catch (err) {
      const e = (err || {}) as ErrorLike;
      if (e.code === 'EADDRINUSE' || e.code === 'EACCES') {
        this.log(`Porta WebDAV ${port} indisponível (${e.code}); usando porta aleatória.`);
        return this._listenOnce(0);
      }
      throw err;
    }
  }

  listen(port = 0): Promise<number> {
    return this.start(port);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      this.port = 0;
      srv.close(() => resolve());
    });
  }

  _fail(res: ServerResponse, err: unknown): void {
    const e = (err || {}) as ErrorLike;
    const code = ERROR_STATUS_MAP[String(e.code)] || 500;
    if (code === 499 || res.destroyed) {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(e.message || err));
  }
}