'use strict';

import crypto = require('node:crypto');
import { readBigIntFromBuffer } from 'telegram/Helpers';
import type { UploadCtx } from './protocol';
import {
  abortUploadError,
  isCancelledNow,
  onCancelled,
  raceCancel,
  type CancellationCheck,
} from '../cancel';

export const SLOW_PART_MS = 1000;
export const PART_SEND_TIMEOUT_MS = 45_000;
export const PROGRESS_HEARTBEAT_MS = 15_000;

export interface PartTimeoutError extends Error {
  code: string;
  isPartTimeout: boolean;
}

export function partLabel(req: unknown): string {
  const r = req as { filePart?: unknown; fileTotalParts?: unknown } | null;
  const part = r && typeof r.filePart === 'number' ? String(r.filePart) : '?';
  const total = r && typeof r.fileTotalParts === 'number' ? `/${r.fileTotalParts}` : '';
  return `${part}${total}`;
}

export function deriveDeterministicFileId(
  contentSha256: string,
  name: string,
  size: number,
  partSize: number,
  ownerId = 'primary',
  dcId: number | string = 0,
): UploadCtx['fileId'] {
  const digest = crypto
    .createHash('sha256')
    .update(`${contentSha256}|${name}|${size}|${partSize}|${ownerId}|${dcId}`, 'utf8')
    .digest()
    .subarray(0, 8);
  digest[7] = digest[7] & 0x7f;
  return readBigIntFromBuffer(digest, true, true);
}

export interface PartSendObservation {
  event: 'started' | 'pending' | 'timeout' | 'settled' | 'settled-after-timeout' | 'settled-after-abandon';
  elapsedMs: number;
  outcome?: 'ok' | 'error';
}

export interface UploadPhaseObservation {
  event: 'pending' | 'settled';
  elapsedMs: number;
  outcome?: 'ok' | 'error';
}

/** Logs only waits that exceed the threshold; fast-path operations stay silent. */
export async function observeSlowPhase<T>(
  task: () => Promise<T>,
  observe: (observation: UploadPhaseObservation) => void,
  slowMs: number = SLOW_PART_MS,
  now: () => number = () => Number(process.hrtime.bigint()) / 1_000_000,
): Promise<T> {
  const startedAt = now();
  let settled = false;
  let pendingLogged = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const emit = (event: UploadPhaseObservation['event'], outcome?: UploadPhaseObservation['outcome']): void => {
    try {
      observe({ event, elapsedMs: Math.max(0, now() - startedAt), outcome });
    } catch {
      // Observability must never alter upload behavior.
    }
  };
  if (slowMs > 0) {
    timer = setTimeout(() => {
      if (settled) return;
      pendingLogged = true;
      emit('pending');
    }, slowMs);
  }
  try {
    const result = await task();
    settled = true;
    if (pendingLogged) emit('settled', 'ok');
    return result;
  } catch (error) {
    settled = true;
    if (pendingLogged) emit('settled', 'error');
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function sendPartWithTimeout(
  sender: { send: (req: unknown) => Promise<unknown> },
  partReq: unknown,
  timeoutMs: number,
  isCancelled?: CancellationCheck,
  observe?: (observation: PartSendObservation) => void,
  slowMs: number = SLOW_PART_MS,
  now: () => number = () => Number(process.hrtime.bigint()) / 1_000_000,
): Promise<unknown> {
  if (isCancelledNow(isCancelled)) {
    return Promise.reject(abortUploadError());
  }
  const startedAt = now();
  let settled = false;
  let timedOut = false;
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let slowTimer: ReturnType<typeof setTimeout> | null = null;
  let disposeCancel = (): void => {};
  const emit = (event: PartSendObservation['event'], outcome?: PartSendObservation['outcome']): void => {
    if (!observe) return;
    try {
      observe({ event, elapsedMs: Math.max(0, now() - startedAt), outcome });
    } catch {
      // Observability must never alter upload behavior.
    }
  };
  emit('started');
  let sendPromise: Promise<unknown>;
  try {
    sendPromise = sender.send(partReq);
  } catch (error) {
    sendPromise = Promise.reject(error);
  }
  const observedSend = sendPromise.then(
    (result) => {
      settled = true;
      if (slowTimer) clearTimeout(slowTimer);
      if (timedOut) emit('settled-after-timeout', 'ok');
      else if (abandoned) emit('settled-after-abandon', 'ok');
      else emit('settled', 'ok');
      return result;
    },
    (error) => {
      settled = true;
      if (slowTimer) clearTimeout(slowTimer);
      if (timedOut) emit('settled-after-timeout', 'error');
      else if (abandoned) emit('settled-after-abandon', 'error');
      else emit('settled', 'error');
      throw error;
    },
  );
  // Attach a rejection handler immediately: a timed-out/cancelled RPC may settle later.
  const abandonedSend = observedSend.then(() => undefined, () => undefined);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      emit('timeout');
      const err = new Error(`ETIMEDOUT: timeout ao enviar parte (${timeoutMs}ms)`) as PartTimeoutError;
      err.code = 'ETIMEDOUT';
      err.isPartTimeout = true;
      reject(err);
    }, timeoutMs);
  });
  if (slowMs > 0) {
    slowTimer = setTimeout(() => {
      if (settled || timedOut || abandoned) return;
      emit('pending');
    }, slowMs);
  }
  const racers: Array<Promise<unknown>> = [observedSend, timeoutPromise];
  if (typeof isCancelled === 'function') {
    const cancelPromise = new Promise<never>((_resolve, reject) => {
      disposeCancel = onCancelled(isCancelled, () => reject(abortUploadError()));
    });
    cancelPromise.catch(() => {});
    racers.push(cancelPromise);
  }
  return Promise.race(racers).finally(() => {
    if (timer) clearTimeout(timer);
    if (slowTimer) clearTimeout(slowTimer);
    disposeCancel();
    if (!settled && !timedOut) abandoned = true;
    void abandonedSend;
  });
}

/** Awaits `waitIfPaused` but aborts promptly if cancellation flips mid-pause. */
export async function waitPausedCancelable(
  waitIfPaused?: () => Promise<void>,
  isCancelled?: CancellationCheck,
): Promise<void> {
  if (!waitIfPaused) return;
  await raceCancel(waitIfPaused(), isCancelled);
}

/**
 * Periodic liveness signal for long internal waits. Emits the current progress
 * fraction (never advances it) so idle watchdogs stay alive without confirming
 * a part. Stops on success/error/cancel and never keeps the process alive.
 */
export function startProgressHeartbeat(
  emit: (() => void) | null | undefined,
  intervalMs: number = PROGRESS_HEARTBEAT_MS,
): () => void {
  if (!emit || !(intervalMs > 0)) return () => {};
  const timer = setInterval(emit, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

export async function acquireOwnerLane(
  botPool: {
    acquire(bytes?: number, isCancelled?: CancellationCheck): Promise<import('./bot-pool').BotLease>;
    primaryEntry(): import('./bot-pool').BotPoolEntry;
  },
  owner?: import('./bot-pool').BotPoolEntry,
  bytes?: number,
  isCancelled?: CancellationCheck,
): Promise<import('./bot-pool').BotLease> {
  if (!owner) return raceCancel(botPool.acquire(bytes, isCancelled), isCancelled);
  if (owner.isDisabled) {
    throw Object.assign(new Error(`Conta Telegram desativada durante a operação: ${owner.id}`), { code: 'EUPLOADOWNERUNAVAILABLE' });
  }
  const pool = owner.pool;
  const lane = await raceCancel(pool.acquire(bytes, isCancelled), isCancelled);
  return { bot: owner, lane, pool };
}

export function releaseOwnerLane(
  botPool: { release(lease: import('./bot-pool').BotLease): void },
  lease: import('./bot-pool').BotLease,
  hasExplicitOwner: boolean,
): void {
  if (!hasExplicitOwner) {
    botPool.release(lease);
    return;
  }
  const pool = lease.pool ?? lease.bot.pool;
  pool.release(lease.lane);
}

export async function resolveOwnerPeer(
  entry: import('./bot-pool').BotPoolEntry,
  sessionManager: import('./bot-sessions').BotSessionManager,
  peer: unknown,
  isCancelled?: CancellationCheck,
  timeoutMs?: number,
): Promise<unknown> {
  if (entry.isPrimary || !entry.token) return peer;
  const session = await sessionManager.getOrCreateSession(
    { id: entry.id, name: entry.name, token: entry.token },
    isCancelled,
    timeoutMs,
  );
  return sessionManager.resolvePeerForBot(session, peer, isCancelled, timeoutMs);
}

export interface TelegramErrorDiagnostics {
  code: string;
  errorMessage: string;
  message: string;
}

function errorRecords(error: unknown): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const pending: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.shift()!;
    if (!current.value || typeof current.value !== 'object' || current.depth > 4) continue;
    const record = current.value as Record<string, unknown>;
    if (seen.has(record)) continue;
    seen.add(record);
    records.push(record);
    enqueueNestedErrors(record, current.depth, pending);
  }
  return records;
}

function enqueueNestedErrors(
  record: Record<string, unknown>,
  depth: number,
  pending: Array<{ value: unknown; depth: number }>,
): void {
  for (const key of ['cause', 'error', 'originalError', 'innerError']) {
    if (record[key] && typeof record[key] === 'object') pending.push({ value: record[key], depth: depth + 1 });
  }
}

function firstText(records: Array<Record<string, unknown>>, key: string): string {
  for (const record of records) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function describeTelegramError(error: unknown): TelegramErrorDiagnostics {
  const records = errorRecords(error);
  const code = firstText(records, 'code');
  const errorMessage = firstText(records, 'errorMessage');
  const message = firstText(records, 'message') || firstText(records, 'name')
    || (typeof error === 'string' ? error : '');
  return { code, errorMessage, message };
}

export function extractTelegramErrorText(err: unknown): string {
  const diagnostic = describeTelegramError(err);
  return diagnostic.errorMessage || diagnostic.message || String(err);
}

export interface SliceReaderHost {
  _readFileSlice(fh: UploadCtx['fh'], localPath: string, begin: number, len: number): Promise<Buffer>;
}

function startSliceRead(storage: SliceReaderHost, ctx: UploadCtx, partIdx: number): Promise<Buffer> {
  const begin = partIdx * ctx.partSize;
  const len = Math.min(ctx.partSize, ctx.size - begin);
  return storage._readFileSlice(ctx.fh, ctx.localPath, begin, len);
}

export function prefetchNextSlice(
  storage: SliceReaderHost & { log?: (...args: unknown[]) => void },
  ctx: UploadCtx,
  prefetched: Map<number, Promise<Buffer>>,
  partIdx: number,
): void {
  if (partIdx >= ctx.partCount || prefetched.has(partIdx) || ctx.state.error) return;
  const promise = startSliceRead(storage, ctx, partIdx);
  // Logs2 A6: prefetch que falha fica registrado (parte+path); o consumo via
  // takeSlice continua rejeitando normalmente p/ o worker — nada é engolido.
  promise.catch((err) => {
    const e = err as { message?: string };
    storage.log?.(`[upload] prefetch falhou parte=${partIdx}/${ctx.partCount} arquivo=${ctx.localPath} erro=${e?.message || String(err)}`);
  });
  prefetched.set(partIdx, promise);
}

export function takeSlice(
  storage: SliceReaderHost,
  ctx: UploadCtx,
  prefetched: Map<number, Promise<Buffer>>,
  partIdx: number,
): Promise<Buffer> {
  const existing = prefetched.get(partIdx);
  if (existing) {
    prefetched.delete(partIdx);
    return existing;
  }
  return startSliceRead(storage, ctx, partIdx);
}
