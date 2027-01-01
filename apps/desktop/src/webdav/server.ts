// Loopback WebDAV server lifecycle and request entry point.
import http = require('node:http');
import fs = require('node:fs');
import path = require('node:path');
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { partTag } from '../index-store';
import type { IndexStore, IndexPart } from '../index-store';
import { clampMaxUploads, UploadPool } from './upload-pool';
import { cleanupTempFiles as cleanupOrphanTempFiles } from './temp-files';
import { deleteOrphanParts } from './orphans';
import { OrphanDeleteJournal } from './orphan-journal';
import { confirmPublishedIndexDeletes, pendingDeleteJournal, pendingPublicationTags } from './publication-deletes';
import { UploadCheckpointStore } from './upload-checkpoint';
import { reconcileConfirmedPublications } from './publication-reconciliation';
import { createTracker } from './tracker';
import { flushIdleDownloadTransfers } from './download-transfer';
import { dispatchMethod } from './router';

/** Quiet window after the last transfer before the cache is re-evaluated. */
const DEFAULT_RECLAIM_DEBOUNCE_MS = 8000;
/** Bounded drain for in-flight transfers on close(). After this, remaining sockets abort named. */
const DEFAULT_CLOSE_DRAIN_MS = 5000;
import { isAuthorized, rawPathname, stripTokenPrefix } from './paths';
import { ERROR_STATUS_MAP } from './constants';
import type {
  DavRequest,
  DriveContext,
  DriveHooks,
  DriveServerCloseOptions,
  DriveServerOptions,
  ErrorLike,
  IsCancelledFn,
  TransferControl,
  TransferEvent,
  TransferTracker,
  WebdavStorage,
} from './types';

function resolveCloseDrainMs(candidate: unknown, fallback = DEFAULT_CLOSE_DRAIN_MS): number {
  const n = Number(candidate);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, 60000);
}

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
  allowPartRetryPark: boolean;
  partRetryParkMs: number | undefined;
  progressHeartbeatMs: number | undefined;
  downloadIdleTimeoutMs: number | undefined;
  downloadBackstopMs: number | undefined;
  token: string | null;
  log: (...args: unknown[]) => void;
  onActivity: () => void;
  onTransferComplete: (item: TransferEvent) => void;
  onTransferError?: (item: TransferEvent & { status: 'error'; error: string }) => void;
  getMasterKey: () => Buffer | null;
  getVaultEpoch: () => number;
  getPartSizeMib: () => number;
  active: Map<string, TransferTracker>;
  _transferControls: Map<string, TransferControl>;
  private _cancelledTransferIds: Set<string>;
  _tmpInUse: Set<string>;
  uploads: UploadPool;
  server: http.Server | null;
  port: number;
  lastRequestAt: number;
  waitForConnectivity: (isCancelled?: IsCancelledFn) => Promise<void>;
  isConnectivityAvailable: () => boolean;
  /** Coalesced post-transfer cache reclaim (see requestCacheReclaim). */
  requestCacheReclaim?: (reason: 'upload' | 'download') => void;
  private _reclaimTimer: ReturnType<typeof setTimeout> | null;
  private _reclaimHook: ((reason: 'upload' | 'download') => void) | null;
  private _reclaimDebounceMs: number;
  private _closeDrainMs: number;
  private _drainWaiters: Array<() => void>;

  constructor({
    index,
    storage,
    tmpDir,
    token,
    log,
    onActivity,
    onTransferComplete,
    onTransferError,
    hooks,
    getMasterKey,
    getVaultEpoch,
    getPartSizeMib,
    maxUploads,
    checkpointDir,
    preserveReplacedParts,
    allowPartRetryPark,
    partRetryParkMs,
    progressHeartbeatMs,
    downloadIdleTimeoutMs,
    downloadBackstopMs,
    reclaimDebounceMs,
    closeDrainTimeoutMs,
    waitForConnectivity,
    isConnectivityAvailable,
  }: DriveServerOptions) {
    this.index = index;
    this.hooks = hooks || {};
    this.storage = storage || null;
    this.tmpDir = tmpDir;
    this.checkpointDir = checkpointDir || path.join(tmpDir, 'checkpoints');
    this.preserveReplacedParts = preserveReplacedParts === true;
    this.allowPartRetryPark = allowPartRetryPark === true;
    this.partRetryParkMs = partRetryParkMs;
    this.progressHeartbeatMs = progressHeartbeatMs;
    this.downloadIdleTimeoutMs = downloadIdleTimeoutMs;
    this.downloadBackstopMs = downloadBackstopMs;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.onTransferComplete = typeof onTransferComplete === 'function' ? onTransferComplete : () => {};
    this.onTransferError = typeof onTransferError === 'function' ? onTransferError : undefined;
    this._reclaimTimer = null;
    this._reclaimHook = null;
    this._reclaimDebounceMs = Math.max(0, Number(reclaimDebounceMs) || DEFAULT_RECLAIM_DEBOUNCE_MS);
    this._closeDrainMs = resolveCloseDrainMs(closeDrainTimeoutMs);
    this._drainWaiters = [];
    this.requestCacheReclaim = (reason: 'upload' | 'download'): void => this._scheduleReclaim(reason);
    this.getMasterKey = typeof getMasterKey === 'function' ? getMasterKey : () => null;
    this.getVaultEpoch = typeof getVaultEpoch === 'function' ? getVaultEpoch : () => 0;
    this.getPartSizeMib = typeof getPartSizeMib === 'function' ? getPartSizeMib : () => 20;
    this.active = new Map();
    this._transferControls = new Map();
    this._cancelledTransferIds = new Set();
    this._tmpInUse = new Set();
    this.uploads = new UploadPool(clampMaxUploads(maxUploads), () => this.onActivity());
    this.uploads.log = (...args: unknown[]) => this.log(...args);
    this.server = null;
    this.port = 0;
    this.lastRequestAt = 0;
    this.waitForConnectivity = waitForConnectivity ?? (() => Promise.resolve());
    this.isConnectivityAvailable = isConnectivityAvailable ?? (() => true);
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
  async _deleteOrphans(parts: IndexPart[]): Promise<void> {
    const journaled = await this._journalOrphanParts(parts, 'coordinator');
    if (!this.storage) {
      this.log(journaled
        ? `Partes órfãs retidas no journal (storage indisponível): ${parts.length}`
        : `Partes órfãs NÃO jornalizadas (storage indisponível): ${parts.length}`);
      return;
    }
    const failedParts = await deleteOrphanParts(this.storage, this.index, this.log, parts);
    await this._discardJournaledOrphans(parts, failedParts);
  }

  /**
   * Releases the old parts of committed PUTs that were waiting for the index to
   * be published. Called by the engine right after a confirmed publication; a
   * failed or unconfirmed publication leaves them journaled (never deleted).
   */
  async confirmIndexPublication(): Promise<number> {
    try {
      return await confirmPublishedIndexDeletes(this, 'publicacao');
    } catch (err) {
      this.log('Não consegui liberar as partes antigas após a publicação:', (err as ErrorLike).message);
      return 0;
    }
  }

  /** Replays journaled orphan deletions against the current index; failures stay journaled for the next sweep. */
  async sweepOrphanDeletes(): Promise<void> {
    try {
      await new OrphanDeleteJournal(this.checkpointDir, this.log).sweepOrphanTmpFiles();
      await pendingDeleteJournal(this).sweepOrphanTmpFiles();
      const journaledParts = await new OrphanDeleteJournal(this.checkpointDir, this.log).load();
      if (!journaledParts.length) return;
      // Partes que esperam a publicação do índice não são órfãs ainda: apagá-las
      // antes deixaria o índice remoto apontando para mensagens inexistentes.
      // Fail-closed: pendência ilegível = não apaga nada nesta varredura.
      const pendingTags = await pendingPublicationTags(this);
      if (pendingTags === null) {
        this.log(`Varredura de órfãos adiada (journal de pendência de publicação ilegível); ${journaledParts.length} parte(s) retidas.`);
        return;
      }
      const sweepableParts = journaledParts.filter((part) => !pendingTags.has(partTag(part)));
      if (!sweepableParts.length) return;
      if (!this.storage) {
        this.log(`Varredura de órfãos adiada (storage indisponível); ${sweepableParts.length} parte(s) retidas no journal.`);
        return;
      }
      const failedParts = await deleteOrphanParts(this.storage, this.index, this.log, sweepableParts);
      await this._discardJournaledOrphans(sweepableParts, failedParts);
      if (failedParts.length > 0) {
        this.log(`Varredura de órfãos: ${failedParts.length} parte(s) seguem retidas para a próxima varredura.`);
      }
    } catch (err) {
      this.log('Varredura de órfãos falhou:', (err as ErrorLike).message);
    }
  }

  private async _journalOrphanParts(parts: readonly IndexPart[], origin: string): Promise<boolean> {
    if (!parts.length) return true;
    try {
      await new OrphanDeleteJournal(this.checkpointDir, this.log).record(parts);
      return true;
    } catch (err) {
      this.log(`Não consegui jornalizar partes órfãs (${origin}):`, (err as ErrorLike).message);
      return false;
    }
  }

  private async _discardJournaledOrphans(parts: readonly IndexPart[], failedParts: readonly IndexPart[]): Promise<void> {
    if (!parts.length) return;
    try {
      const failedTags = new Set(failedParts.map((part) => partTag(part)));
      const succeededParts = parts.filter((part) => !failedTags.has(partTag(part)));
      await new OrphanDeleteJournal(this.checkpointDir, this.log).discard(succeededParts);
    } catch (err) {
      this.log('Não consegui atualizar o journal de órfãos:', (err as ErrorLike).message);
    }
  }

  registerTransferControl(id: string, control: TransferControl): void {
    this._cancelledTransferIds.delete(id);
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
    if (this._cancelledTransferIds.has(id)) return true;
    const ctrl = this._transferControls.get(id);
    if (!ctrl || typeof ctrl.cancel !== 'function') return false;
    this._cancelledTransferIds.add(id);
    if (this._cancelledTransferIds.size > 256) {
      const oldest = this._cancelledTransferIds.values().next().value;
      if (oldest !== undefined) this._cancelledTransferIds.delete(oldest);
    }
    try {
      ctrl.cancel();
      return true;
    } catch (error) {
      this._cancelledTransferIds.delete(id);
      throw error;
    }
  }

  retryTransferPart(id: string, partIndex: number): boolean {
    const ctrl = this._transferControls.get(id);
    if (!ctrl || typeof ctrl.retryPart !== 'function') return false;
    return ctrl.retryPart(partIndex);
  }

  _track(type: string, name: string, total: number, relPath = ''): TransferTracker {
    return createTracker(this.active, this.onActivity, type, name, total, relPath);
  }

  _untrack(tracker: TransferTracker): void {
    const hadActive = this.active.has(tracker.id);
    if (tracker.error && hadActive) {
      this.onActivity();
      this.onTransferError?.({
        id: tracker.id,
        type: 'erro',
        direction: /baix|down/i.test(tracker.type || '') ? 'download' : 'upload',
        name: tracker.name,
        path: tracker.path,
        done: tracker.done,
        total: tracker.total,
        started: tracker.started,
        finishedAt: Date.now(),
        ts: Date.now(),
        status: 'error',
        error: tracker.error,
      });
    }
    this._transferControls.delete(tracker.id);
    this.active.delete(tracker.id);
    this.onActivity();
    if (this.active.size === 0 && this._drainWaiters.length > 0) {
      const waiters = this._drainWaiters.splice(0);
      for (const wake of waiters) wake();
    }
  }

  _listenOnce(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => handleRequest(this, req, res).catch((e) => this._fail(res, e, req)));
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
    const requestedPort = Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0;
    await this.reconcilePublicationJournals();
    const resolvedPort = await this._listenOnRequestedPort(requestedPort);
    await this.sweepOrphanDeletes();
    return resolvedPort;
  }

  /** Acknowledges only confirmed publications proven by a matching durable checkpoint or index entry. */
  async reconcilePublicationJournals(): Promise<void> {
    if (!this.storage?.listConfirmedPublications || !this.storage.completePublication) return;
    try {
      const checkpoints = await new UploadCheckpointStore(this.checkpointDir).listAll();
      const result = await reconcileConfirmedPublications(
        {
          listConfirmedPublications: () => this.storage!.listConfirmedPublications!(),
          completePublication: (publicationId) => this.storage!.completePublication!(publicationId),
        },
        checkpoints,
        this.index.allNodes(),
        this.log,
      );
      if (result.inspected) {
        this.log(`[publication-reconcile] inspected=${result.inspected} acknowledged=${result.acknowledged} unmatched=${result.unmatched} failed=${result.failed}`);
      }
    } catch (error) {
      this.log('[publication-reconcile] varredura adiada:', error instanceof Error ? error.message : String(error));
    }
  }

  private async _listenOnRequestedPort(requestedPort: number): Promise<number> {
    if (requestedPort <= 0) return this._listenOnce(0);
    try {
      return await this._listenOnce(requestedPort);
    } catch (err) {
      const e = (err || {}) as ErrorLike;
      if (e.code === 'EADDRINUSE' || e.code === 'EACCES') {
        this.log(`Porta WebDAV ${requestedPort} indisponível (${e.code}); usando porta aleatória.`);
        return this._listenOnce(0);
      }
      throw err;
    }
  }

  listen(port = 0): Promise<number> {
    return this.start(port);
  }

  /**
   * Bounded-drain shutdown (contrato ServerClose): stop accepting new
   * connections, drop idle keep-alive at once, give in-flight transfers up
   * to the drain bound to finish undisturbed, then abort the rest named.
   */
  async close(options?: DriveServerCloseOptions): Promise<void> {
    const srv = this.server;
    if (!srv) return;
    this.server = null;
    this.port = 0;
    if (this._reclaimTimer) {
      clearTimeout(this._reclaimTimer);
      this._reclaimTimer = null;
    }

    // srv.close() stops accepting and resolves when every connection ends;
    // that callback is the backstop, the drain below paces it.
    const closed = new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
    srv.closeIdleConnections();
    flushIdleDownloadTransfers(this);

    if (this.active.size > 0) {
      const drainMs = resolveCloseDrainMs(options?.drainTimeoutMs, this._closeDrainMs);
      const drained = await this._waitForDrain(drainMs);
      if (!drained) {
        let aborted = 0;
        srv.closeIdleConnections();
        // ponytail: Node nao expoe contagem de sockets ativos; o n nomeado e
        // o de transferencias em voo, nao o de sockets. Upgrade: rastrear
        // sockets via 'connection' se o log precisar do n exato de sockets.
        aborted = this.active.size;
        srv.closeAllConnections();
        this.log(
          `ServerClose drain excedido (${drainMs}ms): ${aborted} transferência(s) em voo abortada(s) no fechamento.`,
        );
      } else {
        // Transfers that just finished may have left keep-alive sockets idle;
        // drop them so the close callback is not held by the 30s timeout.
        srv.closeIdleConnections();
      }
    }

    await closed;
  }

  /** Resolves true when in-flight transfers empty, false when the bound hits. */
  private _waitForDrain(ms: number): Promise<boolean> {
    if (this.active.size === 0) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this._drainWaiters = this._drainWaiters.filter((w) => w !== wake);
        resolve(false);
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      const wake = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this._drainWaiters.push(wake);
    });
  }

  _fail(res: ServerResponse, err: unknown, req?: { method?: string; url?: string }): void {
    const e = (err || {}) as ErrorLike;
    const code = ERROR_STATUS_MAP[String(e.code)] || 500;
    // Logs2 A3/A5: 1 linha estruturada por falha (antes só o 500 logava; 4xx eram mudos).
    const classe = code === 499 ? 'cancel' : code === 412 ? 'cas' : code === 423 ? 'elocked' : code === 500 ? 'interno' : 'outro';
    this.log(`[put] falha-resposta method=${req?.method || ''} path=${req?.url || ''} http=${code} classe=${classe} code=${String(e.code ?? '')} erro=${e.message || String(err)}`);
    if (code === 499 || res.destroyed) {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (res.headersSent) {
      // Stream de progresso (200-provisório) já saiu: status final não pode
      // trocar. Fecha com o erro no corpo p/ o cliente não ver sucesso.
      if (!res.writableEnded) res.end(`: progress error ${e.message || String(err)}\n`);
      return;
    }
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(e.message || err));
  }
}