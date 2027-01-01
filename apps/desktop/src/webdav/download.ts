// GET/HEAD: resolve the file key, stream decrypted byte ranges and emit transfer events.
import path = require('node:path');
import type { IncomingMessage, ServerResponse, OutgoingHttpHeaders } from 'node:http';
import * as cryptoMod from '../crypto';
import { baseOf } from '../index-store';
import type { IndexNode, IndexPart } from '../index-store';
import { MIME_BY_EXT } from './constants';
import { encodeHref, escapeXml, formatEtag } from './xml';
import { parseByteRange } from './range';
import type { DriveContext, ErrorLike, RangeInfo, ReadCryptoContext, TransferTracker } from './types';
import { downloadTransferRegistry } from './download-transfer';

function resolveFileKey(ctx: DriveContext, res: ServerResponse, node: IndexNode): { ok: true; fileKey: Buffer | null } | { ok: false } {
  if (!node.wrappedKey) return { ok: true, fileKey: null };
  const masterKey = ctx.getMasterKey();
  if (!masterKey) {
    res.writeHead(423, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Cofre bloqueado');
    return { ok: false };
  }
  try {
    return { ok: true, fileKey: cryptoMod.unwrapFileKey(masterKey, node.wrappedKey as cryptoMod.EncryptedEnvelope, node.fileId ?? '') };
  } catch (e) {
    ctx.log('Falha ao decifrar chave do arquivo', node.path, (e as ErrorLike).message);
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Chave do arquivo inválida');
    return { ok: false };
  }
}

/**
 * Idle watchdog for a silent download stall (parity with the upload tap
 * backstop in upload-bridge.ts: a source that emits N chunks and then
 * goes silent forever must fail bounded, not hang the GET forever).
 * Production default mirrors the upload idle (120s); tests inject a short
 * window via ctx.downloadIdleTimeoutMs. Any chunk (data or end) re-arms.
 * ponytail: total backstop below (R1) — a source progressing 1 byte per
 * idle window re-arms forever; the cap kills only transfers slower than
 * DOWNLOAD_BACKSTOP_MIN_BPS, never a legitimately slow download (C-P/L1).
 */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;

/** Pessimistic floor for the download total cap: 512 KiB/s (upload parity, BACKSTOP_MIN_BPS). */
export const DOWNLOAD_BACKSTOP_MIN_BPS = 512 * 1024;
/** Slack on top of the pessimistic transfer time (upload parity: BACKSTOP_GRACE_MS). */
export const DOWNLOAD_BACKSTOP_GRACE_MS = 300_000;
/** Hard ceiling: a day. Anything slower is a hang, not a transfer (upload parity). */
export const DOWNLOAD_BACKSTOP_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Total cap for one download, sized from the requested byte range.
 * Configurable override: ctx.downloadBackstopMs (>0 wins verbatim, the
 * upload backstopMs shape). Default: bytes / 512KiB/s + 5min grace,
 * clamped to [idleWindow, 24h] so a tiny range still gets at least one
 * idle window before the cap can fire.
 */
export function downloadBackstopTimeoutMs(
  configuredMs: number | undefined,
  rangeBytes: number,
  idleMs: number,
): number {
  if (configuredMs && configuredMs > 0) return configuredMs;
  const bytes = Math.max(0, Math.floor(Number(rangeBytes) || 0));
  const pessimistic = Math.ceil(bytes / DOWNLOAD_BACKSTOP_MIN_BPS) * 1000 + DOWNLOAD_BACKSTOP_GRACE_MS;
  return Math.min(DOWNLOAD_BACKSTOP_MAX_MS, Math.max(idleMs, pessimistic));
}

function nextWithIdle<T>(iterator: AsyncIterator<T>, idleMs: number, pathName: string): Promise<IteratorResult<T>> {
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = Object.assign(
        new Error(`Download ${pathName}: tempo esgotado — sem progresso há ${Math.round(idleMs / 1000)}s (idle timeout)`),
        { code: 'EDLIDLE' },
      );
      // Force the generator closed so its finally unwinds and the Range
      // request settles in streamDownload's finally. Fire-and-forget:
      // the stall error settles the race first; return() may itself hang on
      // a never-settling source, so it must not block rejection.
      void iterator.return?.(err).catch(() => {});
      reject(err);
    }, idleMs);
    if (typeof timer.unref === 'function') timer.unref();
    iterator.next().then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } },
    );
  });
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const cleanup = (): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    const finish = (): void => {
      cleanup();
      resolve();
    };
    const onDrain = (): void => finish();
    const onClose = (): void => finish();
    res.once('drain', onDrain);
    res.once('close', onClose);
    // Close can race the listener registration between the initial check
    // and the subscriptions; settle immediately if the socket is already gone.
    if (res.destroyed || res.writableEnded) finish();
  });
}

interface DownloadStreamState {
  aborted: boolean;
  fileKey: Buffer | null;
  startEpoch: number;
  tracker: TransferTracker;
  report: (start: number, endExclusive: number) => void;
  waitIfPaused: () => Promise<void>;
  connectivityCancelled?: import('./types').IsCancelledFn;
}

function buildDownloadHeaders(node: IndexNode, size: number, rangeInfo: RangeInfo): OutgoingHttpHeaders {
  const ext = path.extname(node.path).toLowerCase();
  const headers: OutgoingHttpHeaders = {
    'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
    'Content-Length': size === 0 ? 0 : rangeInfo.end - rangeInfo.start + 1,
    'Accept-Ranges': 'bytes',
    'Last-Modified': new Date(node.mtime!).toUTCString(),
    ETag: formatEtag(node, size),
  };
  if (rangeInfo.status === 206) {
    headers['Content-Range'] = `bytes ${rangeInfo.start}-${rangeInfo.end}/${size}`;
  }
  return headers;
}

async function streamPartSlice(
  ctx: DriveContext,
  res: ServerResponse,
  node: IndexNode,
  part: IndexPart,
  partIndex: number,
  slice: { s: number; e: number },
  state: DownloadStreamState,
  fileOffset: number,
): Promise<void> {
  const cryptoCtx: ReadCryptoContext | null = state.fileKey
    ? { fileKey: state.fileKey, fileId: node.fileId as string, partIndex }
    : null;
  // ponytail: manual iterator so the idle watchdog can race each next()
  // against a timer; for-await cannot be interrupted once the source hangs.
  // The watchdog clock starts BEFORE the first chunk (parity with armCap:
  // total silence from byte zero is still bounded).
  const idleMs = ctx.downloadIdleTimeoutMs && ctx.downloadIdleTimeoutMs > 0
    ? ctx.downloadIdleTimeoutMs
    : DOWNLOAD_IDLE_TIMEOUT_MS;
  const iterator = ctx.storage!.readRange(part, slice.s, slice.e, cryptoCtx, state.connectivityCancelled)[Symbol.asyncIterator]();
  let received = 0;
  for (;;) {
    await state.waitIfPaused();
    if (state.aborted) break;
    const { done, value: buf } = await nextWithIdle(iterator, idleMs, node.path);
    if (done) break;
    if (state.aborted) break;
    if (node.wrappedKey && (ctx.getVaultEpoch() !== state.startEpoch || !ctx.getMasterKey())) {
      state.aborted = true;
      res.destroy(Object.assign(new Error('Cofre bloqueado durante leitura'), { code: 'ELOCKED' }));
      break;
    }
    state.report(fileOffset + received, fileOffset + received + buf.length);
    received += buf.length;
    if (Date.now() - (state.tracker.warning || 0) > 1000) {
      state.tracker.warning = Date.now();
      ctx.onActivity();
    }
    if (!res.write(buf)) {
      await waitForDrainOrClose(res);
      if (state.aborted || res.destroyed) break;
    }
  }
}

function totalCapError(pathName: string, capMs: number): Error {
  return Object.assign(
    new Error(`Download ${pathName}: tempo esgotado (limite total de ${capMs} ms)`),
    { code: 'EDLTOTAL' },
  );
}

async function streamDownload(
  ctx: DriveContext,
  res: ServerResponse,
  node: IndexNode,
  start: number,
  end: number,
  fileKey: Buffer | null,
  startEpoch: number
): Promise<void> {
  const download = downloadTransferRegistry(ctx).begin(node.path, baseOf(node.path), node.size || 0);
  const tracker = download.tracker;
  let failure: Error | null = null;
  // Total cap (R1): armed from the first byte of the range, never re-armed
  // by progress — only the idle re-arms. Cleared when the download settles.
  const capMs = downloadBackstopTimeoutMs(
    ctx.downloadBackstopMs,
    end - start + 1,
    ctx.downloadIdleTimeoutMs && ctx.downloadIdleTimeoutMs > 0 ? ctx.downloadIdleTimeoutMs : DOWNLOAD_IDLE_TIMEOUT_MS,
  );
  const cancelConnectivityWaiters = (): void => {
    for (const cancel of [...connectivityCancelListeners]) cancel();
  };
  const capTimer = setTimeout(() => {
    failure = totalCapError(node.path, capMs);
    state.aborted = true;
    wake();
    cancelConnectivityWaiters();
    // Name the kill in the tracker + log BEFORE destroying the socket:
    // res.destroy(err) alone aborts the client silently (no server-side
    // record), unlike the idle path which throws through the catch below.
    tracker.error = failure.message;
    ctx.onActivity();
    ctx.log('Falha ao ler', node.path, tracker.error);
    if (!res.destroyed && !res.writableEnded) res.destroy();
  }, capMs);
  if (typeof capTimer.unref === 'function') capTimer.unref();
  let paused = false;
  const resumeResolvers: Array<() => void> = [];
  const connectivityCancelListeners = new Set<() => void>();
  const connectivityCancelled = Object.assign(() => state.aborted, {
    onCancel: (listener: () => void): (() => void) => {
      connectivityCancelListeners.add(listener);
      return () => connectivityCancelListeners.delete(listener);
    },
  });
  const wake = (): void => {
    const list = resumeResolvers.splice(0);
    for (const fn of list) fn();
  };
  const state = {
    aborted: false,
    fileKey,
    startEpoch,
    tracker,
    report: (rangeStart: number, rangeEnd: number): void => download.report(rangeStart, rangeEnd),
    connectivityCancelled,
    waitIfPaused: async (): Promise<void> => {
      const connectivityPaused = ctx.isConnectivityAvailable?.() === false;
      if (connectivityPaused) { tracker.connectivityPaused = true; tracker.paused = true; tracker.speedBps = 0; ctx.onActivity(); }
      try { await ctx.waitForConnectivity?.(connectivityCancelled); }
      finally {
        if (connectivityPaused) { tracker.connectivityPaused = false; tracker.paused = paused; tracker.manualPaused = paused; ctx.onActivity(); }
      }
      if (!paused || state.aborted) return;
      await new Promise<void>((resolve) => resumeResolvers.push(resolve));
    },
  };
  res.on('close', () => {
    state.aborted = true;
    wake();
    cancelConnectivityWaiters();
  });
  download.attachControl({
    pause: () => {
      if (paused) return true;
      paused = true;
      tracker.paused = true;
      tracker.manualPaused = true;
      tracker.speedBps = 0;
      ctx.onActivity();
      return true;
    },
    resume: () => {
      if (!paused) return true;
      paused = false;
      tracker.manualPaused = false;
      tracker.paused = tracker.connectivityPaused === true;
      wake();
      ctx.onActivity();
      return true;
    },
    cancel: () => {
      state.aborted = true;
      wake();
      cancelConnectivityWaiters();
      if (!res.destroyed && !res.writableEnded) res.destroy();
    },
  });
  try {
    let partStart = 0;
    const parts = node.parts || [];
    for (let i = 0; i < parts.length && !state.aborted; i++) {
      const part = parts[i];
      const partEnd = partStart + (part.size || 0) - 1;
      if (partEnd >= start && partStart <= end) {
        const slice = { s: Math.max(start, partStart) - partStart, e: Math.min(end, partEnd) - partStart };
        await streamPartSlice(ctx, res, node, part, i, slice, state, partStart + slice.s);
      }
      partStart += part.size || 0;
    }
    if (state.aborted) return;
    ctx.log(`Download ${node.path} bytes=${end - start + 1} range=${start}-${end} partes=${parts.length}`);
    res.end();
  } catch (e) {
    // Parity with put-upload.ts:297 — record the failure on the tracker
    // BEFORE _untrack so the renderer routes this download to Erros
    // (hasSnapshotError) instead of Concluídas.
    failure = e instanceof Error ? e : new Error(String(e));
    tracker.error = failure.message;
    ctx.onActivity();
    ctx.log('Falha ao ler', node.path, (e as ErrorLike).message);
    res.destroy(failure);
  } finally {
    clearTimeout(capTimer);
    download.finish(failure, state.aborted && !failure);
  }
}

function serveDirectoryHtml(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, node: IndexNode): void {
  const items = ctx.index.list(node.path)
    .map((c) => `<li><a href="${escapeXml(encodeHref(c.path, c.type === 'dir'))}">${escapeXml(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`)
    .join('');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${escapeXml(node.path)}</h3><ul>${items}</ul>`);
}

async function readHydrationRange(
  ctx: DriveContext,
  node: IndexNode,
  start: number,
  end: number,
  fileKey: Buffer | null,
  startEpoch: number,
  cancelled: import('./types').IsCancelledFn,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let partStart = 0;
  let received = 0;
  for (let i = 0; i < (node.parts || []).length; i++) {
    const part = node.parts![i];
    const partEnd = partStart + (part.size || 0) - 1;
    if (partEnd >= start && partStart <= end) {
      if (cancelled()) throw Object.assign(new Error('Hidratação cancelada'), { code: 'ECONNABORTED' });
      if (node.wrappedKey && (ctx.getVaultEpoch() !== startEpoch || !ctx.getMasterKey())) {
        throw Object.assign(new Error('Cofre bloqueado durante leitura'), { code: 'ELOCKED' });
      }
      const sliceStart = Math.max(start, partStart) - partStart;
      const sliceEnd = Math.min(end, partEnd) - partStart;
      const cryptoCtx: ReadCryptoContext | null = fileKey
        ? { fileKey, fileId: node.fileId as string, partIndex: i }
        : null;
      for await (const chunk of ctx.storage!.readRange(part, sliceStart, sliceEnd, cryptoCtx, cancelled)) {
        chunks.push(Buffer.from(chunk));
        received += chunk.length;
      }
    }
    partStart += part.size || 0;
  }
  const expected = end - start + 1;
  if (received !== expected) {
    throw Object.assign(new Error('Leitura incompleta do DriveServer: recebidos ' + received + ' de ' + expected + ' bytes'), { code: 'EINCOMPLETE' });
  }
  return Buffer.concat(chunks, expected);
}

function hydrationErrorCode(error: unknown): string {
  const code = String((error as { code?: unknown })?.code || '');
  if (/^(?:ENOENT|ELOCKED|EACCES|FILE_REFERENCE_REFRESH_EXHAUSTED|FLOOD_WAIT)/i.test(code)) return code.slice(0, 64);
  if (/^(?:ECONN|ETIMEDOUT|EPIPE|EHOST|ENET|EAI_)/i.test(code)) return 'TELEGRAM_TRANSPORT';
  return code ? code.slice(0, 64) : 'HYDRATION_FAILED';
}
export async function handleGet(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  const node = ctx.index.get(reqPath);
  if (!node) { res.writeHead(404); res.end(); return; }
  if (node.type === 'dir') return serveDirectoryHtml(ctx, req, res, node);

  const startEpoch = ctx.getVaultEpoch();
  const keyRes = resolveFileKey(ctx, res, node);
  if (!keyRes.ok) return;

  try {
    const size = node.size || 0;
    const rangeInfo = parseByteRange(req.headers.range, size);
    if ('invalid' in rangeInfo) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    if (req.method !== 'HEAD' && size > 0 && typeof ctx.storage?.readRange !== 'function') {
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Telegram ainda conectando');
      return;
    }
    if (req.method === 'HEAD' || size === 0) {
      res.writeHead(rangeInfo.status, buildDownloadHeaders(node, size, rangeInfo));
      res.end();
      return;
    }
    // Cloud Files requests bounded 512-KiB ranges. Buffer only this authenticated
    // internal request so an upstream Telegram failure can still become a valid
    // structured HTTP response before headers are committed.
    if (req.headers['x-televault-hydration'] === '1') {
      const length = rangeInfo.end - rangeInfo.start + 1;
      if (length > 1024 * 1024) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 'RANGE_TOO_LARGE', error: 'Intervalo de hidratação excede o limite' }));
        return;
      }
      try {
        const bytes = await readHydrationRange(
          ctx, node, rangeInfo.start, rangeInfo.end, keyRes.fileKey, startEpoch,
          () => req.aborted || res.destroyed,
        );
        res.writeHead(rangeInfo.status, buildDownloadHeaders(node, size, rangeInfo));
        res.end(bytes);
      } catch (error) {
        const code = hydrationErrorCode(error);
        const status = code === 'ENOENT' ? 404 : code === 'EACCES' ? 403 : code === 'ELOCKED' ? 423 : 502;
        const message = error instanceof Error ? error.message.slice(0, 512) : 'Falha na hidratação';
        ctx.log('Falha de hidratação', node.path, code, message);
        if (!res.destroyed && !res.headersSent) {
          const body = Buffer.from(JSON.stringify({ code, error: message }));
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, Connection: 'close' });
          res.end(body);
        }
      }
      return;
    }
    res.writeHead(rangeInfo.status, buildDownloadHeaders(node, size, rangeInfo));
    await streamDownload(ctx, res, node, rangeInfo.start, rangeInfo.end, keyRes.fileKey, startEpoch);
  } finally {
    if (keyRes.fileKey) keyRes.fileKey.fill(0);
  }
}