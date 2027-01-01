'use strict';
// CfApi Phase 3: real UploadBridge + PlaceholderStateApi.
// The loopback DriveServer already encrypts, chunks and commits to the index,
// so this client speaks plain WebDAV — no crypto or upload logic is repeated
// here. The sidecar is reached through an injected `send`, never imported, so
// this module cannot create a cycle with src/cfapi.ts.

import fs = require('node:fs');
import { StringDecoder } from 'node:string_decoder';
import { pipeline, Transform, type Readable } from 'node:stream';
import http = require('node:http');
import crypto = require('node:crypto');
import { encryptedSizeForPlain } from '../crypto';
import { syncRelativePath, type UploadBridge, type PlaceholderStateApi, type UploadConditions } from './sync-bridge';

export interface CfApiRemoteBridgeConfig {
  /** Absolute SyncRoot path (e.g. C:\TeleVault). */
  syncRootPath: string;
  /** Loopback WebDAV base (e.g. http://127.0.0.1:48721). */
  baseUrl: string;
  /** Bearer token issued for the loopback server. */
  token: string;
  /** Sends a command to the cfapi sidecar (bound to CfApiManager.sendCommand). */
  send: (cmd: Record<string, unknown>) => Promise<unknown>;
  timeoutMs?: number;
  /** Milliseconds without a byte before a streaming body is declared dead. */
  idleTimeoutMs?: number;
  /** Absolute cap for a streaming body; defaults to {@link backstopTimeoutMs}. */
  backstopMs?: number;
  /**
   * Concurrent uploads sharing the link. The backstop's throughput floor is
   * divided by this, so the total cap scales with the configured parallelism.
   * Defaults to 1 (single transfer) when not provided.
   */
  maxConcurrent?: number;
  /** Injectable HTTP client; defaults to the native module. */
  httpRequest?: typeof http.request;
  log?: (...args: unknown[]) => void;
}

interface HttpResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

/** Absolute local path -> WebDAV path relative to the SyncRoot root ("/"). */
export function toRemotePath(syncRootPath: string, absPath: string): string {
  const root = syncRootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = absPath.replace(/\\/g, '/');
  if (abs === root) return '/';
  const rootLc = root.toLowerCase();
  const absLc = abs.toLowerCase();
  if (!absLc.startsWith(`${rootLc}/`)) {
    throw new Error(`Caminho fora da SyncRoot: ${absPath}`);
  }
  return abs.slice(root.length);
}

/** Percent-encodes each segment, keeping the leading slash. */
export function encodeRemotePath(remotePath: string): string {
  const normalized = remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
  return normalized.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/**
 * Stable id derived from the WebDAV path.
 * ponytail: the index keeps the real fileId but PROPFIND does not expose it,
 * so this hash is the contract until the sidecar/server reports one; swap it
 * for the PROPFIND value here and no caller changes.
 */
function stableFileId(remotePath: string): string {
  return crypto.createHash('sha256').update(remotePath).digest('hex').slice(0, 32);
}

const RETRY_AFTER_DEFAULT_MS = 1000;
const RETRY_AFTER_MIN_MS = 100;
const RETRY_AFTER_MAX_MS = 300_000;

/** Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into clamped ms. */
export function parseRetryAfterMs(headerValue: unknown, nowMs: number = Date.now()): number | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(seconds * 1000)));
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, targetMs - nowMs));
}

/** True when a DriveServer error body describes an active upload lock. */
export function isUploadInProgressBody(body: string | undefined): boolean {
  if (!body) return false;
  return /j[áa] existe uma publica[çc][ãa]o ativa|EUPLOADINPROGRESS/i.test(body);
}

/** Maps the statuses that need their own message; everything else is generic. */
function assertOk(status: number, method: string, remotePath: string, headers?: http.IncomingHttpHeaders, body?: string): void {
  if (status >= 200 && status < 300) return;
  if ((status === 409 || status === 423 || status === 500) && isUploadInProgressBody(body)) {
    throw Object.assign(
      new Error(`DriveServer informou publicação ativa (${status}) em ${method} ${remotePath}.`),
      { code: 'EUPLOADINPROGRESS', httpStatus: status },
    );
  }
  if (status === 401) {
    throw new Error('DriveServer recusou a requisição (401): token WebDAV inválido ou expirado.');
  }
  if (status === 409) {
    throw new Error(`DriveServer recusou ${method} ${remotePath} (409): pasta pai inexistente ou destino em uso.`);
  }
  if (status === 412) {
    throw Object.assign(new Error(`DriveServer recusou ${method} ${remotePath} (412): versão do índice mudou durante a operação.`), { code: 'EINDEXVERSIONCONFLICT' });
  }
  if (status === 503) {
    const retryAfterMs = parseRetryAfterMs(headers?.['retry-after']) ?? RETRY_AFTER_DEFAULT_MS;
    throw Object.assign(
      new Error(`DriveServer indisponível (503) ao executar ${method} ${remotePath}; tentar novamente em ${retryAfterMs}ms.`),
      { code: 'ESERVICEUNAVAILABLE', httpStatus: 503, retryAfterMs },
    );
  }
  if (status === 507) {
    throw new Error(`DriveServer sem espaço (507) ao enviar ${remotePath}.`);
  }
  throw new Error(`DriveServer respondeu ${status} a ${method} ${remotePath}.`);
}

/** Floor used to size a per-request timeout: 2 MB/s. */
export const MIN_TRANSFER_BPS = 2 * 1024 * 1024;

const PROGRESS_ERROR_PREFIX = ': progress error';
const PROGRESS_CONFLICT_PREFIX = ': progress conflict';

interface ProgressFrameContext {
  method: string;
  remotePath: string;
}

interface ProgressScan {
  tail: string;
  error: Error | null;
}

/** Turns a server progress frame into a named error, or null for liveness frames. */
function progressFrameError(line: string, context: ProgressFrameContext): Error | null {
  const trimmed = line.trim();
  if (trimmed.startsWith(PROGRESS_ERROR_PREFIX)) {
    const detail = trimmed.slice(PROGRESS_ERROR_PREFIX.length).trim();
    return new Error(`${context.method} ${context.remotePath}: ${detail || 'falha no envio (stream de progresso)'}`);
  }
  if (trimmed.startsWith(PROGRESS_CONFLICT_PREFIX)) {
    return Object.assign(
      new Error(`DriveServer recusou ${context.method} ${context.remotePath} (412): versão do índice mudou durante a operação.`),
      { code: 'EINDEXVERSIONCONFLICT' },
    );
  }
  return null;
}

/**
 * Scans complete '\n'-terminated frames plus the leftover tail. On flush (end
 * of response) the tail is parsed too, so a final frame without a trailing
 * newline can never be mistaken for success.
 */
function scanProgressFrames(
  tail: string,
  chunk: string,
  flush: boolean,
  context: ProgressFrameContext,
): ProgressScan {
  const lines = (tail + chunk).split('\n');
  const remainder = lines.pop() ?? '';
  const candidates = flush ? [...lines, remainder] : lines;
  for (const line of candidates) {
    const error = progressFrameError(line, context);
    if (error) return { tail: '', error };
  }
  return { tail: flush ? '' : remainder, error: null };
}

/**
 * A request timeout grows with the body so a large file is not cut mid-upload.
 * Used for requests without a body stream (PROPFIND, MKCOL, DELETE, MOVE), where
 * the whole exchange is short and a single deadline is the right shape.
 */
export function requestTimeoutMs(configuredMs: number | undefined, contentLength: number | undefined): number {
  const base = configuredMs ?? 120_000;
  if (!contentLength || contentLength <= 0) return base;
  return Math.max(base, Math.ceil(contentLength / MIN_TRANSFER_BPS) * 1000);
}

/**
 * No byte may move for this long before the transfer is declared dead. Two
 * minutes is far above any single 512 KiB chunk round-trip, so a slow link keeps
 * going while a genuinely stuck socket fails quickly.
 */
export const IDLE_TIMEOUT_MS = 120_000;

/** Faixas de piso para idle timeout conforme o tamanho do corpo (bytes). */
export const IDLE_TIMEOUT_SMALL_BYTES = 64 * 1024 * 1024; // 64 MiB
export const IDLE_TIMEOUT_LARGE_BYTES = 512 * 1024 * 1024; // 512 MiB
export const IDLE_TIMEOUT_SMALL_MS = 240_000;
export const IDLE_TIMEOUT_MEDIUM_MS = 360_000;
export const IDLE_TIMEOUT_LARGE_MS = 600_000;

/**
 * Calcula o idle timeout efetivo respeitando um valor configurado explícito
 * quando fornecido, ou escalando por faixa de tamanho de arquivo (com fallback
 * para IDLE_TIMEOUT_MS quando não há contentLength).
 */
export function resolveIdleTimeoutMs(
  configuredMs: number | undefined,
  contentLength: number | undefined,
): number {
  if (typeof configuredMs === 'number' && Number.isFinite(configuredMs) && configuredMs > 0) {
    return configuredMs;
  }
  if (!contentLength || contentLength <= 0) return IDLE_TIMEOUT_MS;
  if (contentLength >= IDLE_TIMEOUT_LARGE_BYTES) return IDLE_TIMEOUT_LARGE_MS;
  if (contentLength >= IDLE_TIMEOUT_SMALL_BYTES) return IDLE_TIMEOUT_MEDIUM_MS;
  return IDLE_TIMEOUT_SMALL_MS;
}

/** Pessimistic floor for the total cap: half the throughput requestTimeoutMs assumes. */
export const BACKSTOP_MIN_BPS = 512 * 1024;

/** Extra slack on top of the pessimistic transfer time. */
export const BACKSTOP_GRACE_MS = 300_000;

/**
 * Hard ceiling on the backstop. Scaling the floor by concurrency makes the worst
 * case (2 GiB body at 100 concurrent) ~114 h, which would protect nothing, so the
 * cap is bounded to a day. Anything slower than this is a hang, not a transfer.
 */
export const BACKSTOP_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Total cap for a streaming body, used only as a hang backstop.
 *
 * The throughput floor is SHARED across concurrent uploads: with N transfers in
 * flight each one gets `BACKSTOP_MIN_BPS / N` bytes/s. Measured production rates
 * were median 0.22 MB/s per upload at 20 concurrent, so a flat 0.5 MB/s per
 * upload cut 74 healthy-but-slow transfers in one session. Scaling with the
 * concurrency keeps the estimate honest; the real stall detector is
 * {@link IDLE_TIMEOUT_MS}.
 *
 * The cap is never stricter than the plain per-request value.
 */
export function backstopTimeoutMs(
  configuredMs: number | undefined,
  contentLength: number | undefined,
  maxConcurrent: number | undefined = 1,
): number {
  const current = requestTimeoutMs(configuredMs, contentLength);
  if (!contentLength || contentLength <= 0) return current;
  const concurrency = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
  const perStreamBps = Math.max(1, BACKSTOP_MIN_BPS / concurrency);
  const pessimistic = Math.ceil(contentLength / perStreamBps) * 1000 + BACKSTOP_GRACE_MS;
  return Math.min(BACKSTOP_MAX_MS, Math.max(current, pessimistic));
}

/** WebDAV client for the loopback DriveServer: upload, delete, move, state. */
export class CfApiRemoteBridge implements UploadBridge, PlaceholderStateApi {
  private readonly _cfg: CfApiRemoteBridgeConfig;
  private readonly _timeoutMs: number;

  constructor(cfg: CfApiRemoteBridgeConfig) {
    this._cfg = cfg;
    this._timeoutMs = cfg.timeoutMs ?? 120_000;
  }

  async uploadFile(absPath: string, conditions?: UploadConditions): Promise<{ fileId: string; encSize: number; size: number }> {
    const remote = toRemotePath(this._cfg.syncRootPath, absPath);
    // When the caller already opened and identity-checked the file, stream from that
    // same handle: never reopen by path, so a name swap after the check cannot divert.
    const opened = conditions?.openStream ? await conditions.openStream() : null;
    const size = opened ? opened.size : await this._statSize(absPath);
    const sourceMtimeMs = await this._statMtimeMs(absPath);
    await this._ensureParentDirectories(remote);
    const headers: Record<string, string | number> = { 'Content-Length': size };
    if (sourceMtimeMs !== undefined) headers['X-TeleVault-Source-Mtime-Ms'] = sourceMtimeMs;
    if (conditions && Object.prototype.hasOwnProperty.call(conditions, 'expectedIndexVersion')) {
      headers['X-TeleVault-Expected-Index-Version'] = conditions.expectedIndexVersion ?? 'absent';
    }
    const res = await this._send('PUT', remote, {
      stream: opened ? opened.stream : fs.createReadStream(absPath),
      headers,
      contentLength: size,
    });
    assertOk(res.status, 'PUT', remote, res.headers, res.body);
    return { fileId: stableFileId(remote), encSize: encryptedSizeForPlain(size), size };
  }

  async deleteFile(absPath: string): Promise<void> {
    const remote = toRemotePath(this._cfg.syncRootPath, absPath);
    const res = await this._send('DELETE', remote);
    assertOk(res.status, 'DELETE', remote, res.headers, res.body);
  }

  async renameFile(from: string, to: string): Promise<void> {
    const fromRemote = toRemotePath(this._cfg.syncRootPath, from);
    const toRemote = toRemotePath(this._cfg.syncRootPath, to);
    await this._ensureParentDirectories(toRemote);
    const destination = new URL(encodeRemotePath(toRemote), this._cfg.baseUrl).toString();
    const res = await this._send('MOVE', fromRemote, {
      headers: { Destination: destination, Overwrite: 'T' },
    });
    assertOk(res.status, 'MOVE', fromRemote, res.headers, res.body);
  }

  /**
   * Uploads `localPath` under `remoteName` (a sibling conflict-copy name), so a
   * conflicting remote version is preserved instead of overwritten.
   */
  async conflictCopy(localPath: string, remoteName: string): Promise<{ fileId: string; encSize: number; size: number }> {
    const remote = toRemotePath(this._cfg.syncRootPath, remoteName);
    const size = await this._statSize(localPath);
    await this._ensureParentDirectories(remote);
    const res = await this._send('PUT', remote, {
      stream: fs.createReadStream(localPath),
      headers: { 'Content-Length': size },
      contentLength: size,
    });
    assertOk(res.status, 'PUT', remote, res.headers, res.body);
    return { fileId: stableFileId(remote), encSize: encryptedSizeForPlain(size), size };
  }

  /** CF_IN_SYNC_STATE_* for one placeholder; the sidecar owns the cldapi call. */
  async setInSyncState(absPath: string, state: number): Promise<void> {
    const relPath = syncRelativePath(this._cfg.syncRootPath, absPath);
    if (!relPath) {
      throw new Error(`setInSyncState path must be inside SyncRoot: ${absPath}`);
    }
    try {
      await this._cfg.send({ action: 'setInSyncState', path: relPath, state });
    } catch (e) {
      // 0x80070178 (ERROR_NOT_A_CLOUD_FILE): path is no longer a placeholder,
      // which is not an error for us. Swallow it, surface everything else.
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('80070178') || /arquivo n[ãa]o [ée]/i.test(msg) || /not a cloud file/i.test(msg)) {
        this._cfg.log?.('CfApi: setInSyncState ignorado (não é placeholder):', relPath, msg);
        return;
      }
      throw e;
    }
  }

  /** Converts an ordinary local file into a hydrated IN_SYNC CFAPI placeholder. */
  async convertFileToPlaceholder(absPath: string): Promise<void> {
    const relPath = syncRelativePath(this._cfg.syncRootPath, absPath);
    if (!relPath) {
      throw new Error(`convertFileToPlaceholder path must be inside SyncRoot: ${absPath}`);
    }
    await this._cfg.send({ action: 'convertFileToPlaceholder', path: relPath });
  }

  /** Refreshes the Windows Explorer shell icon overlay for one SyncRoot item. */
  async notifyShellItem(absPath: string): Promise<void> {
    const relPath = syncRelativePath(this._cfg.syncRootPath, absPath);
    if (!relPath) {
      throw new Error(`notifyShellItem path must be inside SyncRoot: ${absPath}`);
    }
    await this._cfg.send({ action: 'notifyShellItem', path: relPath, isDir: false });
  }

  private async _statMtimeMs(absPath: string): Promise<number | undefined> {
    try {
      const value = Math.trunc((await fs.promises.stat(absPath)).mtimeMs);
      return Number.isFinite(value) && value >= 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async _statSize(absPath: string): Promise<number> {
    try {
      return (await fs.promises.stat(absPath)).size;
    } catch (e) {
      throw new Error(`Arquivo local indisponível para upload: ${absPath} (${(e as Error).message})`);
    }
  }

  /**
   * Ensures every parent is a remote collection before PUT. MKCOL is attempted
   * only after a depth-zero PROPFIND reports 404; an existing file at that path
   * is never treated as a directory or overwritten. Concurrent creators are
   * resolved by re-checking a 405 response with PROPFIND.
   */
  private async _ensureParentDirectories(remotePath: string): Promise<void> {
    const segments = remotePath.split('/').filter(Boolean).slice(0, -1);
    let current = '';
    for (const segment of segments) {
      current += `/${segment}`;
      const existing = await this._send('PROPFIND', current, { headers: { Depth: '0' } });
      if (existing.status === 207) {
        this._assertCollection(existing.body, current);
        continue;
      }
      if (existing.status !== 404) {
        throw new Error(`DriveServer respondeu ${existing.status} a PROPFIND ${current}.`);
      }

      const created = await this._send('MKCOL', current);
      if (created.status >= 200 && created.status < 300) continue;
      if (created.status === 405) {
        const raced = await this._send('PROPFIND', current, { headers: { Depth: '0' } });
        if (raced.status === 207) {
          this._assertCollection(raced.body, current);
          continue;
        }
        if (raced.status === 404) {
          throw new Error(`MKCOL ${current} falhou (405), mas o destino não existe após a verificação.`);
        }
        throw new Error(`DriveServer respondeu ${raced.status} ao verificar MKCOL ${current}.`);
      }
      assertOk(created.status, 'MKCOL', current, created.headers, created.body);
    }
  }

  private _assertCollection(body: string, remotePath: string): void {
    if (!/<(?:[A-Za-z0-9_-]+:)?collection(?:\s*\/?>)/i.test(body)) {
      throw new Error(`Destino pai existe e não é diretório: ${remotePath}`);
    }
  }

  private _send(
    method: string,
    remotePath: string,
    opts: { stream?: Readable; headers?: Record<string, string | number>; contentLength?: number } = {},
  ): Promise<HttpResult> {
    const url = new URL(encodeRemotePath(remotePath), this._cfg.baseUrl);
    // A body stream is judged by inactivity; a bodiless request by one deadline.
    const idleTimeoutMs = resolveIdleTimeoutMs(this._cfg.idleTimeoutMs, opts.contentLength);
    const totalCapMs = opts.stream
      ? (this._cfg.backstopMs ?? backstopTimeoutMs(this._timeoutMs, opts.contentLength, this._cfg.maxConcurrent))
      : requestTimeoutMs(this._timeoutMs, opts.contentLength);
    return new Promise<HttpResult>((resolve, reject) => {
      let settled = false;
      let bodyStarted = false;
      let tapChunks = 0;
      let lastProgressAt = Date.now();
      let lastProgressKind = 'inicio';
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let capTimer: ReturnType<typeof setTimeout> | null = null;
      let activeRequest: http.ClientRequest | null = null;
      let activeResponse: http.IncomingMessage | null = null;
      const wantsProgressAck = Boolean(opts.stream) && method === 'PUT';
      const clearTimers = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        if (capTimer) clearTimeout(capTimer);
        idleTimer = null;
        capTimer = null;
      };
      const destroyTransfer = (): void => {
        // Destroying the request closes the socket, so the server sees the
        // abort promptly (res 'close' -> isCancelled.onCancel) and releases
        // slot/crypto/heartbeat in its finally instead of staying a zombie.
        if (opts.stream) opts.stream.destroy();
        if (activeResponse && !activeResponse.destroyed) activeResponse.destroy();
        if (activeRequest && !activeRequest.destroyed) activeRequest.destroy();
      };
      const finish = (fn: (v: HttpResult) => void, value: HttpResult): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (opts.stream) opts.stream.destroy();
        fn(value);
      };
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        destroyTransfer();
        reject(err);
      };
      const onIdleTimeout = (): void => {
        const waitMs = Date.now() - lastProgressAt;
        const seconds = Math.round(waitMs / 1000);
        this._cfg.log?.(`[put-bridge] idle-timeout path=${remotePath} waitMs=${waitMs} lastProgress=${lastProgressKind}`);
        fail(new Error(
          `${method} ${remotePath}: tempo esgotado — sem progresso há ${seconds}s (idle timeout)`,
        ));
      };
      // Restarts the inactivity deadline; a request that is still moving resets it.
      // Logs2 item 1: progresso = byte OU ack do servidor (parte lógica
      // concluída). Sem nenhum dos dois por idleTimeoutMs, morte nomeada.
      // O timer do caminho de erro mantém o loop vivo até o settle rejeitar
      // nomeado: sem isso um transporte em memória (sem socket) deixa o loop
      // drenar e o node:test cancela a promise pendente (ver #151 /
      // tests/cli-hunt-vega-unref-settle.test.js). clearTimers() limpa no settle.
      const armIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(onIdleTimeout, idleTimeoutMs);
      };
      const markProgress = (kind: string): void => {
        lastProgressAt = Date.now();
        lastProgressKind = kind;
      };
      const armCap = (): void => {
        capTimer = setTimeout(() => {
          fail(new Error(`${method} ${remotePath}: tempo esgotado (limite total de ${totalCapMs} ms)`));
        }, totalCapMs);
      };

      const requestFn = this._cfg.httpRequest ?? http.request;
      const req = requestFn(
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${this._cfg.token}`,
            ...opts.headers,
            ...(wantsProgressAck ? { Expect: '100-continue' } : {}),
          },
        },
        (res) => {
          activeResponse = res;
          const chunks: Buffer[] = [];
          const isProgressStream = wantsProgressAck && res.statusCode === 200;
          // Follow-up frame CAS: buffer de cauda — frame partido entre chunks
          // TCP não escapa; progresso só remarca com frame COMPLETO (\n) e o
          // end drena a cauda para erro/conflito sem '\n' final.
          let progressTail = '';
          const progressDecoder = new StringDecoder('utf8');
          const applyProgressScan = (scan: ProgressScan): void => {
            progressTail = scan.tail;
            if (scan.error) {
              if (isUploadInProgressBody(scan.error.message)) {
                fail(Object.assign(scan.error, { code: 'EUPLOADINPROGRESS' }));
                return;
              }
              fail(scan.error);
            }
          };
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            // Stream de progresso (200 + comentários ': progress ...' do
            // servidor): cada chunk — mesmo frame parcial — prova que o
            // servidor está vivo e renova o idle armado; NÃO entra no body.
            if (isProgressStream) {
              markProgress('ack-stream');
              if (idleTimer) armIdle();
              applyProgressScan(scanProgressFrames(progressTail, progressDecoder.write(chunk), false, { method, remotePath }));
              return;
            }
            // Apos o corpo iniciar, resposta renova; nunca arma sozinha.
            markProgress('resposta');
            if (opts.stream && bodyStarted && idleTimer) armIdle();
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (isProgressStream) {
              const remainingTail = progressTail + progressDecoder.end();
              if (remainingTail) {
                applyProgressScan(scanProgressFrames('', remainingTail, true, { method, remotePath }));
              }
            }
            finish(resolve, {
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
            });
          });
          res.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
          res.on('aborted', () => fail(new Error(`${method} ${remotePath}: resposta interrompida antes do fim.`)));
          res.on('close', () => {
            if (settled || res.complete) return;
            fail(new Error(`${method} ${remotePath}: conexão encerrada antes do fim da resposta.`));
          });
        },
      );
      activeRequest = req;
      req.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))));
      // Logs2 item 1: 100 Continue com header de progresso = ack do servidor
      // trabalhando (fila/envio). Renova o idle JÁ ARMADO mesmo sem byte do
      // cliente — nunca arma sozinho (contrato pré-1º-chunk preservado: quem
      // cobre o silêncio total pré-byte é o backstop, como hoje).
      const onProgressAck = (): void => {
        markProgress('ack-100');
        if (idleTimer) armIdle();
      };
      req.on('continue', onProgressAck);
      req.on('information', (info: { statusCode?: number; headers?: Record<string, string | string[]> }) => {
        if (info?.statusCode === 100) {
          // ponytail: header de progresso num 100 interino é descartado pelo
          // parser HTTP do Node (só o primeiro 100 chega com headers). Não
          // dependemos dele p/ renovar — o EVENTO 100 já é o ack. Upgrade:
          // chunk de progresso no corpo se precisar do índice da parte.
          onProgressAck();
        }
      });
      if (!opts.stream) {
        armCap();
        req.end();
        return;
      }
      armCap();
      // Contrato do idle (deliberacao Maestro/Onyx + Watchtower): o idle
      // arma SOMENTE com chunk real sustentado do tap. Corpo nao iniciado
      // (PUT legitimo atras da licenca de cripto/slot) nunca arma — quem
      // cobre esse regime e o backstop total acima. O 1o chunk so marca:
      // a rajada inicial do kernel com o servidor gateado entrega
      // exatamente este chunk sem drenagem util (medido).
      const progressTap = new Transform({
        transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void) {
          tapChunks++;
          markProgress('bytes-cliente');
          if (!bodyStarted) {
            bodyStarted = true;
          } else {
            armIdle();
          }
          cb(null, chunk);
        },
      });
      req.on('drain', () => {
        // Drain renova apos o inicio; arma somente quando o tap ja viu
        // chunk sustentado (>=2) — a rajada gateada gera drain@~13ms com
        // tap=1 e nao pode armar (medido).
        if (bodyStarted && tapChunks >= 2) armIdle();
        else if (idleTimer) armIdle();
      });
      progressTap.on('error', (e: Error) => fail(e));
      // pipeline destroys both ends on either error, so a timeout never leaks the fd.
      pipeline(opts.stream, progressTap, req, (err) => {
        if (err) fail(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }
}
