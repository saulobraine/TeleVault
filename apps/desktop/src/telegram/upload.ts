'use strict';
// Chunked upload pipeline: per-lane pacing, retries, parallel workers and media send.
import fs = require('node:fs');
import crypto = require('node:crypto');
import path = require('node:path');
import { Api } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import { TelegramStorage } from './storage';
import { MediaDcConnectionPool } from './media-dc-pool';
import { ByteTokenBucket } from '../byte-token-bucket';
import { BotPool } from './bot-pool';
import type { BotLease, BotPoolEntry } from './bot-pool';
import { BotSessionManager, BOT_ADMIN_ERR_RE } from './bot-sessions';
import { computeFileHandleSha256 } from './upload-part-checkpoint';
import type { PublicationRecord } from './upload-publication-journal';
import type { PartCheckpointTracker } from './upload-part-checkpoint';
import type { TgMessage, UploadStats, UploadState, UploadCtx, ChatRef } from './protocol';
import {
  UPLOAD_PART_SIZE,
  UPLOAD_MAX_PARTS,
  LARGE_FILE_THRESHOLD,
  KB,
  TRANSIENT_NET_RE,
  TRANSIENT_MEDIA_RE,
  SESSION_REVOKED_RE,
  abortUploadError,
  bigIntOf,
  isAbortError,
  raceCancel,
  sleepCancelable,
  partCacheScope,
} from './protocol';
import {
  SLOW_PART_MS, PART_SEND_TIMEOUT_MS, PROGRESS_HEARTBEAT_MS, partLabel, deriveDeterministicFileId,
  sendPartWithTimeout, acquireOwnerLane, releaseOwnerLane, resolveOwnerPeer,
  extractTelegramErrorText, describeTelegramError, prefetchNextSlice, takeSlice, waitPausedCancelable,
  startProgressHeartbeat
} from './upload-helpers';
import { normalizePartSizeKib, VALID_PART_SIZES_KIB } from '../tuning';

const PREFETCH_BUFFERS = new WeakMap<UploadCtx, Map<number, Promise<Buffer>>>();
const PART_RESUME_STATE = new WeakMap<UploadCtx, { completed: Set<number>; tracker: PartCheckpointTracker | null }>();

function getPrefetchMap(ctx: UploadCtx): Map<number, Promise<Buffer>> {
  let map = PREFETCH_BUFFERS.get(ctx);
  if (!map) {
    map = new Map();
    PREFETCH_BUFFERS.set(ctx, map);
  }
  return map;
}

function fileVersion(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function publicationOwnerFingerprint(storage: TelegramStorage, owner: BotPoolEntry): string {
  const identity = owner.token
    ? `bot:${owner.id}:${owner.token}`
    : `primary:${owner.id}:${storage.client.session?.save?.() ?? 'session-unavailable'}`;
  return crypto.createHash('sha256').update(identity, 'utf8').digest('hex');
}

function validateCaptionEntities(caption: string, entities?: readonly unknown[]): unknown[] | undefined {
  if (entities === undefined) return undefined;
  if (!Array.isArray(entities)) throw new TypeError('Caption entities devem ser uma lista.');
  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') throw new TypeError('Caption entity inválida.');
    const value = entity as { offset?: unknown; length?: unknown };
    if (!Number.isInteger(value.offset) || !Number.isInteger(value.length) || (value.offset as number) < 0 || (value.length as number) <= 0 || (value.offset as number) + (value.length as number) > caption.length) {
      throw new RangeError('Caption entity fora dos limites do texto (offsets Telegram em UTF-16).');
    }
  }
  return [...entities];
}

function publicationPeerFingerprint(peer: unknown): string {
  const value = peer && typeof peer === 'object' ? peer as Record<string, unknown> : {};
  const identity = ['className', 'channelId', 'chatId', 'userId', 'accessHash']
    .map((key) => `${key}=${value[key] === undefined ? '' : String(value[key])}`)
    .join('|');
  return crypto.createHash('sha256').update(identity, 'utf8').digest('hex');
}

/** Normalizes Telegram errors (including thrown strings) so log lines never carry empty message/code. */
function errorLogFields(error: unknown): string {
  const rec = error as { errorMessage?: unknown; message?: unknown; code?: unknown } | null;
  const text = extractTelegramErrorText(error);
  const rawMessage = rec?.message === undefined || rec?.message === null ? '' : String(rec.message);
  return `errorMessage=${String(rec?.errorMessage || '')} message=${rawMessage || text} code=${String(rec?.code ?? '')}`;
}

declare module './storage' {
  interface TelegramStorage {
    _botPool?: BotPool | null;
    _botTokens?: string[];
    _bots?: Array<{ id: string; name: string; token: string }>;
    _botSessionManager?: BotSessionManager | null;
    _uploadByteBucket?: ByteTokenBucket;
    _progressHeartbeatMs?: number;
    _progressHeartbeatMsFor(): number;
    _uploadByteBucketFor(): ByteTokenBucket;
    _mediaPoolFor(): MediaDcConnectionPool;
    _botSessionManagerFor(): BotSessionManager;
    _botPoolFor(): BotPool;
    _waitForConnectivity?: () => Promise<void>;
    setConnectivityGate(wait: (() => Promise<void>) | null): void;
    _readFileSlice(fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer>;
    _recoverPartTransport(botPool: BotPool, entry: BotPoolEntry | undefined, isCancelled?: () => boolean, timeoutMs?: number, label?: string): Promise<void>;
    _sendPartWithRetry(partReq: unknown, state: UploadState, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, onProgress?: (p: number, botName?: string) => void): Promise<void>;
    _runUploadWorker(ctx: UploadCtx): Promise<void>;
    _uploadParts(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<unknown>;
    _sendMedia(peer: unknown, handle: unknown, caption: string, name: string, publication: PublicationRecord, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry, captionEntities?: readonly unknown[]): Promise<TgMessage>;
    _tryParallelUpload(localPath: string, size: number, name: string, onProgress?: (p: number, botName?: string) => void, stats?: UploadStats | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, owner?: BotPoolEntry): Promise<unknown>;
    uploadFile(localPath: string, displayName?: string, caption?: string, onProgress?: (p: number, botName?: string) => void, ref?: ChatRef | null, isCancelled?: () => boolean, waitIfPaused?: () => Promise<void>, publicationId?: string, captionEntities?: readonly unknown[], preferredOwnerId?: string): Promise<{ msgId: number; size: number }>;
    completePublication(publicationId: string): Promise<void>;
  }
}

TelegramStorage.prototype.setConnectivityGate = function (this: TelegramStorage, wait: (() => Promise<void>) | null): void {
  this._waitForConnectivity = wait ?? undefined;
};

TelegramStorage.prototype._progressHeartbeatMsFor = function (this: TelegramStorage): number {
  const candidate = Number(this._progressHeartbeatMs);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : PROGRESS_HEARTBEAT_MS;
};

TelegramStorage.prototype._uploadByteBucketFor = function (this: TelegramStorage): ByteTokenBucket {
  if (!this._uploadByteBucket) {
    this._uploadByteBucket = new ByteTokenBucket({
      limitKibPerSec: this.tuning?.uploadLimitKibPerSec ?? 0,
    });
  }
  return this._uploadByteBucket;
};

/** Lazily builds the dedicated upload pool (one sender + N lanes). */
TelegramStorage.prototype._mediaPoolFor = function (this: TelegramStorage): MediaDcConnectionPool {
  if (this._mediaPool) return this._mediaPool;
  const dcId = this.getDcId();
  const t = this.tuning;
  this._mediaPool = new MediaDcConnectionPool({
    client: this.client,
    dcId,
    mainDcId: dcId,
    lanes: t.uploadLanes,
    minIntervalMs: t.minIntervalMs,
    startIntervalMs: t.startIntervalMs,
    maxIntervalMs: t.maxIntervalMs,
    floodIntervalMs: t.floodIntervalMs,
    floodMarginMs: t.floodMarginMs,
    jitterMs: t.jitterMs,
    cooldownMs: t.cooldownMs,
    increaseFactor: t.increaseFactor,
    decayFactor: t.decayFactor,
    decayEvery: t.decayEvery,
    uploadLimitKibPerSec: t.uploadLimitKibPerSec,
    byteBucket: this._uploadByteBucketFor(),
    resolveTimeoutMs: Number(t.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS,
    reconnect: async () => {
      if (typeof this.client.disconnect === 'function') await this.client.disconnect();
      if (typeof this.client.connect === 'function') await this.client.connect();
    },
    log: this.log,
  });
  return this._mediaPool;
};

TelegramStorage.prototype._botSessionManagerFor = function (this: TelegramStorage): BotSessionManager {
  if (this._botSessionManager) return this._botSessionManager;
  this._botSessionManager = new BotSessionManager({
    apiId: this.apiId,
    apiHash: this.apiHash,
    uploadByteBucket: this._uploadByteBucketFor(),
    getTuning: () => this.tuning,
    log: this.log,
  });
  return this._botSessionManager;
};

/** Lazily builds the multi-bot rotation pool with real isolated MTProto bot sessions. */
TelegramStorage.prototype._botPoolFor = function (this: TelegramStorage): BotPool {
  if (this._botPool) return this._botPool;
  const primaryPool = this._mediaPoolFor();
  this._botPool = new BotPool({
    primaryPool,
    primaryClient: this.client,
    tokens: this._botTokens,
    bots: this._bots,
    sessionManager: this._botSessionManagerFor(),
    waitTimeoutMs: Number(this.tuning?.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS,
    log: this.log,
  });
  return this._botPool;
};

TelegramStorage.prototype._readFileSlice = async function (this: TelegramStorage, fh: fs.promises.FileHandle, localPath: string, begin: number, len: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const { bytesRead } = await fh.read(buf, offset, len - offset, begin + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== len) throw new Error(`Leitura curta de ${localPath} no offset ${begin}: ${offset}/${len}`);
  return buf;
};

TelegramStorage.prototype._recoverPartTransport = async function (
  this: TelegramStorage,
  botPool: BotPool,
  entry: BotPoolEntry | undefined,
  isCancelled?: () => boolean,
  timeoutMs?: number,
  label = '?',
): Promise<void> {
  const recover = (botPool as unknown as {
    recoverAfterTimeout?: (entry: BotPoolEntry, isCancelled?: () => boolean, timeoutMs?: number) => Promise<void>;
  }).recoverAfterTimeout;
  if (typeof recover !== 'function' || !entry) return;
  if (isCancelled && isCancelled()) throw abortUploadError();
  try {
    await recover.call(botPool, entry, isCancelled, timeoutMs);
  } catch (recoverErr) {
    if (isAbortError(recoverErr) || (isCancelled && isCancelled())) throw abortUploadError();
    this.log(`[upload] recuperacao pos-timeout falhou parte=${label} ${errorLogFields(recoverErr)}`);
  }
};

TelegramStorage.prototype._sendPartWithRetry = async function (
  this: TelegramStorage,
  partReq: unknown,
  state: UploadState,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  onProgress?: (p: number, botName?: string) => void,
): Promise<void> {
  const botPool = this._botPoolFor();
  let retries = 0;
  const stopHeartbeat = startProgressHeartbeat(onProgress && state.totalBytes
    ? () => onProgress(Math.min(1, state.uploaded / (state.totalBytes as number)), state.lastBotName)
    : null, this._progressHeartbeatMsFor());
  try {
    for (;;) {
      if (state.error) throw state.error;
      if (waitIfPaused) await waitPausedCancelable(waitIfPaused, isCancelled);
      if (state.error) throw state.error;
      if (isCancelled && isCancelled()) throw abortUploadError();
      let lease: BotLease | undefined;
      const releaseCurrentLease = (): void => {
        if (!lease) return;
        releaseOwnerLane(botPool, lease, Boolean(owner));
        lease = undefined;
      };
      try {
        const partBytes = (partReq as { bytes?: { length?: number } } | null)?.bytes?.length;
        lease = await acquireOwnerLane(botPool, owner, partBytes, isCancelled);
        if (state.error) throw state.error;
        if (isCancelled && isCancelled()) throw abortUploadError();
        const sender = await raceCancel(botPool.senderFor(lease, isCancelled), isCancelled);
        const tSend = Date.now();
        const timeoutMs = Math.max(10, Number(this.tuning.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
        await sendPartWithTimeout(sender, partReq, timeoutMs, isCancelled);
        const sendMs = Date.now() - tSend;
        state.lastBotName = lease.bot.name;
        botPool.reportSuccess(lease.bot.id, lease.pool);
        if (sendMs >= SLOW_PART_MS) this.log(`Parte ${partLabel(partReq)} lenta: ${sendMs}ms (${lease.bot.name} [${lease.bot.id}] lane ${lease.lane.index})`);
        if (retries > 0 || state.floods > 0) {
          this.log(`[upload] parte=${partLabel(partReq)} concluida apos ${retries + state.floods + 1} tentativas latencia=${sendMs}ms floods=${state.floods} retries=${state.retries}`);
        }
        return;
      } catch (e) {
        const err = e as { code?: string; seconds?: number; errorMessage?: string; message?: string; isPartTimeout?: boolean; isTransportTimeout?: boolean } | null;
        const label = partLabel(partReq);
        const attempt = retries + state.floods + 1;
        const errText = extractTelegramErrorText(e);
        const crus = errorLogFields(e);
        const logResumo = () => this.log(`[upload] resumo parte=${label} tentativas=${attempt} floods=${state.floods} retries=${state.retries} ${crus}`);
        const timeoutMs = Math.max(10, Number(this.tuning.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
        if (err?.code === 'ECONNABORTED') {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
          logResumo();
          throw e;
        }
        if (isCancelled && isCancelled()) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=cancelado throw=cancelado ${crus}`);
          logResumo();
          throw abortUploadError();
        }
        if (SESSION_REVOKED_RE.test(errText)) {
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=session-revoked throw=session-revoked ${crus}`);
          logResumo();
          throw e;
        }
        // A timeout only ends our wait; it cannot cancel an MTProto request already
        // written to the socket. SaveFilePart/SaveBigFilePart are idempotent for the
        // same fileId+part, so we invalidate the suspect sender/session, reconnect and
        // resend the SAME part up to the retry ceiling. Visible media (SendMedia) keeps
        // its fail-without-retry ambiguity rule in _sendMedia.
        if (err?.isPartTimeout) {
          const timedOutBot = lease?.bot ?? owner;
          if (++retries < 8) {
            state.retries++;
            this.log(`[upload] parte=${label} tentativa ${attempt} classe=timeout-part-send decisao=retry-recover backoff 500ms ${crus}`);
            releaseCurrentLease();
            await this._recoverPartTransport(botPool, timedOutBot, isCancelled, timeoutMs, label);
            await sleepCancelable(500, isCancelled);
            continue;
          }
          // Publish the fatal state before releasing the lane in finally. Workers
          // already queued for a lane must observe it and avoid starting new RPCs.
          state.error = e;
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=timeout-part-send decisao=fail-ambiguous ${crus}`);
          logResumo();
          throw e;
        }
        if (err?.seconds || err?.code === '420') {
          state.floods++;
          state.floodMs += Math.max(1, err.seconds || 5) * 1000;
          const botId = lease ? lease.bot.id : 'primary';
          const botName = lease ? lease.bot.name : 'Principal';
          const laneIdx = lease ? lease.lane.index : '?';
          this.log(`FLOOD na parte ${label} (${botName} [${botId}] lane ${laneIdx}): retry_after=${Math.max(1, err.seconds || 5)}s`);
          botPool.reportFlood(botId, err.seconds || 0, lease?.pool);
          if (state.floods >= 8) {
            this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${Math.max(1, err.seconds || 5)}s throw=teto-floods ${crus}`);
            logResumo();
            throw e;
          }
          this.log(`[upload] parte=${label} tentativa ${attempt} classe=flood retry_after=${Math.max(1, err.seconds || 5)}s decisao=retry backoff 500ms ${crus}`);
          releaseCurrentLease();
          await sleepCancelable(500, isCancelled);
          continue;
        }
        const connected = lease ? (lease.pool ?? lease.bot.pool).isConnected() : true;
        const transportBroken = !connected || Boolean(err?.isTransportTimeout);
        const transient = transportBroken || TRANSIENT_NET_RE.test(errText);
        const classe = transient ? 'transiente' : 'outro';
        if (transient && ++retries < 8) {
          const brokenBot = lease?.bot ?? owner;
          state.retries++;
          this.log(`[upload] parte=${label} tentativa ${retries}/8 classe=${classe} decisao=retry backoff 500ms ${crus}`);
          releaseCurrentLease();
          if (transportBroken) {
            await this._recoverPartTransport(botPool, brokenBot, isCancelled, timeoutMs, label);
          }
          await sleepCancelable(500, isCancelled);
          continue;
        }
        this.log(`[upload] parte=${label} tentativa ${attempt} classe=${classe} throw=final ${crus}`);
        logResumo();
        throw e;
      } finally {
        releaseCurrentLease();
      }
    }
  } finally {
    stopHeartbeat();
  }
};

TelegramStorage.prototype._runUploadWorker = async function (this: TelegramStorage, ctx: UploadCtx): Promise<void> {
  const prefetched = getPrefetchMap(ctx);
  const resumeState = PART_RESUME_STATE.get(ctx);
  while (!ctx.state.error) {
    let partIdx = ctx.state.next;
    try {
      if (ctx.waitIfPaused) await waitPausedCancelable(ctx.waitIfPaused, ctx.isCancelled);
      if (ctx.isCancelled && ctx.isCancelled()) throw abortUploadError();
      partIdx = ctx.state.next++;
      if (partIdx >= ctx.partCount) return;
      if (resumeState && resumeState.completed.has(partIdx)) {
        ctx.state.uploaded += Math.min(ctx.partSize, ctx.size - partIdx * ctx.partSize);
        if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size));
        continue;
      }
      const currentRead = takeSlice(this, ctx, prefetched, partIdx);
      prefetchNextSlice(this, ctx, prefetched, partIdx + 1);
      const bytes = await currentRead;
      if (ctx.waitIfPaused) await waitPausedCancelable(ctx.waitIfPaused, ctx.isCancelled);
      if (ctx.isCancelled && ctx.isCancelled()) throw abortUploadError();
      const req = ctx.isLarge
        ? new Api.upload.SaveBigFilePart({ fileId: ctx.fileId, filePart: partIdx, fileTotalParts: ctx.partCount, bytes })
        : new Api.upload.SaveFilePart({ fileId: ctx.fileId, filePart: partIdx, bytes });
      await this._sendPartWithRetry(req, ctx.state, ctx.isCancelled, ctx.waitIfPaused, ctx.owner, ctx.onProgress);
      if (resumeState && resumeState.tracker) await resumeState.tracker.markCompleted(partIdx);
      ctx.state.uploaded += bytes.length;
      if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size), ctx.state.lastBotName);
    } catch (e) {
      this.log(`[upload] worker falhou parte=${partIdx}/${ctx.partCount} classe=erro ${errorLogFields(e)} arquivo=${ctx.localPath}`);
      ctx.state.error = e;
    }
  }
};

TelegramStorage.prototype._uploadParts = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number, botName?: string) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
): Promise<unknown> {
  const t0 = Date.now();
  const botPool = this._botPoolFor();
  const isLarge = size > LARGE_FILE_THRESHOLD;
  const configuredPartSize = normalizePartSizeKib(this.tuning.partSizeKib) * KB;
  const requestedPartSize = isLarge ? configuredPartSize : Math.min(UPLOAD_PART_SIZE, configuredPartSize);
  let partSize = requestedPartSize;
  if (Math.ceil(size / partSize) > UPLOAD_MAX_PARTS) {
    const requiredPartSize = Math.ceil(size / UPLOAD_MAX_PARTS);
    const upgradedKib = VALID_PART_SIZES_KIB.find((kib) => kib * KB >= Math.max(requiredPartSize, requestedPartSize));
    if (upgradedKib === undefined) {
      throw new Error(`Arquivo excede o limite do Telegram de ${UPLOAD_MAX_PARTS} partes.`);
    }
    partSize = upgradedKib * KB;
  }
  const partCount = Math.max(1, Math.ceil(size / partSize));
  const workerCount = Math.min(partCount, owner ? owner.pool.laneCount : botPool.laneCount);
  this.log(`Upload iniciado: ${name} (${(size / KB).toFixed(0)} KiB, ${partCount} parte(s) de ${(partSize / KB).toFixed(0)} KiB, ${workerCount} worker(s))`);

  const cpStore = this._partCheckpointStore;
  const trackParts = Boolean(cpStore && cpStore.shouldTrack(size));
  const fh = await fs.promises.open(localPath, 'r');
  let initialVersion = '';
  const ownerId = owner?.id ?? 'primary';
  const dcId = Number((owner?.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0) || 0;
  let fileId: UploadCtx['fileId'] | undefined = undefined;
  let contentSha256 = '';
  let completed = new Set<number>();
  let tracker: PartCheckpointTracker | null = null;
  let state: UploadState | null = null;
  let ctx: UploadCtx | null = null;
  let fileChanged = false;
  const stopHeartbeat = startProgressHeartbeat(onProgress ? () => {
    const uploaded = state ? state.uploaded : 0;
    onProgress(Math.min(1, size > 0 ? uploaded / size : 0), state?.lastBotName ?? owner?.name);
  } : null, this._progressHeartbeatMsFor());

  try {
    const initialStat = await fh.stat({ bigint: true });
    initialVersion = fileVersion(initialStat);
    if (initialStat.size !== BigInt(size)) {
      throw new Error(`Arquivo mudou antes do upload: tamanho esperado=${size}, atual=${initialStat.size}`);
    }
    if (trackParts) {
      contentSha256 = await computeFileHandleSha256(fh, size);
      if (fileVersion(await fh.stat({ bigint: true })) !== initialVersion) {
        throw new Error('Arquivo foi alterado durante o cálculo do hash; upload cancelado.');
      }
    }
    fileId = trackParts
      ? deriveDeterministicFileId(contentSha256, name, size, partSize, ownerId, dcId)
      : readBigIntFromBuffer(generateRandomBytes(8), true, true);
    completed = trackParts
      ? await cpStore!.prepareResume({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId })
      : new Set<number>();
    tracker = trackParts
      ? cpStore!.createTracker({ fileId: fileId.toString(), totalParts: partCount, partBytes: partSize, contentSha256, ownerId, dcId, completedParts: completed })
      : null;

    state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, lastBotName: owner?.name, totalBytes: size };
    ctx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress, isCancelled, waitIfPaused, owner };
    if (tracker) PART_RESUME_STATE.set(ctx, { completed, tracker });
    await Promise.allSettled(Array.from({ length: workerCount }, () => this._runUploadWorker(ctx!)));

    fileChanged = fileVersion(await fh.stat({ bigint: true })) !== initialVersion;
    if (trackParts && await computeFileHandleSha256(fh, size) !== contentSha256) fileChanged = true;
    if (fileChanged) {
      if (tracker) await cpStore!.remove(fileId.toString(), ownerId, dcId);
      throw new Error('Arquivo foi alterado durante o upload; checkpoint invalidado e envio precisa ser reiniciado.');
    }
    if (state.error) {
      if (tracker) await tracker.flush().catch((flushErr) => {
        this.log(`[upload] flush de checkpoint falhou durante erro primario arquivo=${localPath} erro=${flushErr instanceof Error ? flushErr.message : String(flushErr)}`);
      });
      throw state.error;
    }
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (tracker) await tracker.finish(Boolean(this._publicationJournal));
  } catch (error) {
    try {
      fileChanged = initialVersion !== '' && fileVersion(await fh.stat({ bigint: true })) !== initialVersion;
      if (trackParts && tracker && !fileChanged) {
        fileChanged = await computeFileHandleSha256(fh, size) !== contentSha256;
      }
    } catch {
      // If the descriptor cannot be inspected or re-hashed, invalidate resume state conservatively.
      fileChanged = trackParts && tracker !== null;
    }
    if (fileChanged && tracker && fileId !== undefined) {
      await cpStore!.remove(fileId.toString(), ownerId, dcId).catch((removeErr) => {
        this.log(`[upload] checkpoint nao pode ser invalidado apos mutacao arquivo=${localPath} erro=${removeErr instanceof Error ? removeErr.message : String(removeErr)}`);
      });
    }
    throw error;
  } finally {
    stopHeartbeat();
    if (ctx) {
      PREFETCH_BUFFERS.delete(ctx);
      PART_RESUME_STATE.delete(ctx);
    }
    await fh.close().catch((closeErr) => {
      if (state?.error) {
        this.log(`[upload] close do arquivo falhou durante erro primario arquivo=${localPath} erro=${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      }
    });
  }
  if (fileId === undefined || !state) throw new Error('Estado interno do upload incompleto.');
  if (stats) {
    Object.assign(stats, {
      partSize,
      partCount,
      floods: state.floods,
      floodMs: state.floodMs,
      reenvios: state.retries,
      partesMs: Date.now() - t0,
    });
  }
  return isLarge
    ? new Api.InputFileBig({ id: fileId, parts: partCount, name })
    : new Api.InputFile({ id: fileId, parts: partCount, name, md5Checksum: '' });
};

TelegramStorage.prototype._sendMedia = async function (
  this: TelegramStorage,
  peer: unknown,
  handle: unknown,
  caption: string,
  name: string,
  publication: PublicationRecord,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
  captionEntities?: readonly unknown[],
): Promise<TgMessage> {
  const pool = owner ? owner.pool : this._mediaPoolFor();
  const client = owner?.client ?? this.client;
  for (let attempt = 0; ; attempt++) {
    if (waitIfPaused) await waitPausedCancelable(waitIfPaused, isCancelled);
    if (isCancelled && isCancelled()) throw abortUploadError();
    try {
      const mediaBytes = typeof (handle as { size?: unknown })?.size === 'number' ? (handle as { size: number }).size : 0;
      const msg = await pool.run(async () => {
        if (isCancelled && isCancelled()) throw abortUploadError();
        const request = new Api.messages.SendMedia({
          peer: peer as never,
          media: new Api.InputMediaUploadedDocument({ file: handle as never, mimeType: 'application/octet-stream', attributes: [new Api.DocumentAttributeFilename({ fileName: name })], forceFile: true }),
          message: caption,
          entities: captionEntities as never,
          randomId: bigIntOf(publication.randomId) as never,
        });
        const result = await client.invoke(request);
        return client.getResponseMessage(request, result, peer);
      }, mediaBytes, isCancelled);
      if (this._publicationJournal) await this._publicationJournal.confirm(publication, msg.id);
      pool.notifySuccess();
      if (attempt > 0) this.log(`[upload:media] concluida apos ${attempt + 1} tentativas`);
      return msg;
    } catch (e) {
      const err = e as { errorMessage?: string; seconds?: number; code?: string; message?: string; isMediaCommitAmbiguous?: boolean };
      const diagnostic = describeTelegramError(e);
      const crus = `errorMessage=${diagnostic.errorMessage} message=${diagnostic.message} code=${diagnostic.code}`;
      const msg = extractTelegramErrorText(e);
      const ambiguousTransport = Boolean(err.isMediaCommitAmbiguous)
        || /TIMEOUT|ECONNRESET|ECONNABORTED|EPIPE|closed|disconnect|socket hang up/i.test(msg);
      if (isCancelled && isCancelled()) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=cancelado throw=cancelado ${crus}`);
        const cancelled = abortUploadError();
        if (ambiguousTransport) Object.assign(cancelled, { isMediaCommitAmbiguous: true });
        throw cancelled;
      }
      if (SESSION_REVOKED_RE.test(msg)) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=session-revoked throw=session-revoked ${crus}`);
        throw e;
      }
      const isFlood = !!(err.seconds || err.code === '420');
      if (isFlood) {
        pool.notifyFlood(err.seconds || 0);
        if (attempt >= 5) {
          this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood throw=teto ${crus}`);
          throw e;
        }
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=flood decisao=retry ${crus}`);
        continue;
      }
      if (ambiguousTransport) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=resultado-ambiguo decisao=fail-sem-retry ${crus}`);
        const ambiguousError = e instanceof Error ? e : new Error(msg || String(e));
        Object.assign(ambiguousError, { isMediaCommitAmbiguous: true });
        throw ambiguousError;
      }
      if (!TRANSIENT_MEDIA_RE.test(msg) || attempt >= 5) {
        this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=${TRANSIENT_MEDIA_RE.test(msg) ? 'transiente' : 'outro'} throw=final ${crus}`);
        throw e;
      }
      const waitMs = 1000 * (attempt + 1);
      this.log(`Envio da mídia falhou (tentativa ${attempt + 1}), repetindo em ${Math.round(waitMs / 1000)}s:`, msg || err.message);
      this.log(`[upload:media] tentativa ${attempt + 1}/6 classe=transiente decisao=retry backoff ${waitMs}ms ${crus}`);
      await sleepCancelable(waitMs, isCancelled);
    }
  }
};
TelegramStorage.prototype.completePublication = async function (this: TelegramStorage, publicationId: string): Promise<void> {
  if (!this._publicationJournal) return;
  const record = await this._publicationJournal.load(publicationId);
  if (record?.state !== 'confirmed') throw new Error(`Publicação ainda não confirmada; journal preservado: ${publicationId}`);
  if (record.partCheckpoint) {
    await this._partCheckpointStore?.remove(record.partCheckpoint.fileId, record.partCheckpoint.ownerId, record.partCheckpoint.dcId);
  }
  await this._publicationJournal.acknowledge(publicationId);
};

TelegramStorage.prototype._tryParallelUpload = async function (
  this: TelegramStorage,
  localPath: string,
  size: number,
  name: string,
  onProgress?: (p: number, botName?: string) => void,
  stats?: UploadStats | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  owner?: BotPoolEntry,
): Promise<unknown> {
  try {
    return await this._uploadParts(localPath, size, name, onProgress, stats, isCancelled, waitIfPaused, owner);
  } catch (e) {
    const err = e as { code?: string; message?: string; isPartTimeout?: boolean };
    const diagnostic = describeTelegramError(e);
    const networkCode = String(diagnostic.code || err?.code || '').toUpperCase();
    const networkText = diagnostic.errorMessage || diagnostic.message;
    const transportFailure = ['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'EPIPE'].includes(networkCode)
      || /network is unreachable|host is unreachable|connection reset|connection refused|socket hang up|timed out|temporary failure in name resolution/i.test(networkText);
    if (err && (err.code === 'ECONNABORTED' || err.isPartTimeout || transportFailure)) {
      if (transportFailure) this.log(`[upload] falha de transporte code=${networkCode || 'unknown'} decisao=sem-fallback-aguardar-reconexao`);
      throw e;
    }
    const errorText = extractTelegramErrorText(e);
    if (/Request Payload is too big|FILE_PARTS_INVALID|FILE_PART_TOO_BIG|FILE_PART_SIZE_INVALID|FILE_PART_SIZE_CHANGED|FILE_PART_INVALID|excede o limite do Telegram/i.test(errorText)) {
      this.log(`[upload] falha de protocolo não recuperável; fallback desativado: ${errorText}`);
      throw e;
    }
    this.log(`[upload] paralelo-falhou code=${diagnostic.code || 'unknown'} errorMessage=${diagnostic.errorMessage || 'n/a'} message=${diagnostic.message || 'n/a'} decisao=fallback-conexao-unica`);
    return null;
  }
};

TelegramStorage.prototype.uploadFile = async function (
  this: TelegramStorage,
  localPath: string,
  displayName?: string,
  caption?: string,
  onProgress?: (p: number, botName?: string) => void,
  ref?: ChatRef | null,
  isCancelled?: () => boolean,
  waitIfPaused?: () => Promise<void>,
  publicationId?: string,
  captionEntities?: readonly unknown[],
  preferredOwnerId?: string,
): Promise<{ msgId: number; size: number }> {
  const waitForTransfer = waitIfPaused ?? this._waitForConnectivity;
  if (waitForTransfer) await waitPausedCancelable(waitForTransfer, isCancelled);
  if (isCancelled && isCancelled()) throw abortUploadError();
  const size = (await fs.promises.stat(localPath)).size;
  const name = displayName || path.basename(localPath);
  const cap = (caption || '').slice(0, 1000);
  const entities = validateCaptionEntities(cap, captionEntities);
  const peer = ref ? this._peerFor(ref) : this.peer;
  const stats: UploadStats = {};
  const t0 = Date.now();
  const operationId = publicationId || crypto.randomUUID();
  const peerFingerprint = publicationPeerFingerprint(peer);
  const existingPublication = await this._publicationJournal?.load(operationId) ?? null;
  if (existingPublication && existingPublication.peerFingerprint !== peerFingerprint) {
    throw new Error(`Destino Telegram mudou desde a publicação pendente; recuperação bloqueada: ${operationId}`);
  }
  if (existingPublication?.state === 'confirmed' && existingPublication.msgId) {
    this.log(`[upload:media] publicação recuperada do journal operationId=${operationId} msgId=${existingPublication.msgId}`);
    return { msgId: existingPublication.msgId, size };
  }
  const botPool = this._botPoolFor();
  let owner = existingPublication
    ? await raceCancel(botPool.acquireEntryById(existingPublication.ownerId), isCancelled)
    : await raceCancel(botPool.acquireEntry(preferredOwnerId, isCancelled), isCancelled);
  if (existingPublication && publicationOwnerFingerprint(this, owner) !== existingPublication.ownerFingerprint) {
    botPool.releaseEntry(owner);
    throw new Error(`Identidade da conta Telegram mudou desde a publicação pendente; recuperação bloqueada: ${operationId}`);
  }
  let publication: PublicationRecord = existingPublication ?? {
    v: 1, operationId, randomId: readBigIntFromBuffer(generateRandomBytes(8), true, true).toString(),
    ownerId: owner.id, ownerFingerprint: publicationOwnerFingerprint(this, owner), peerFingerprint, state: 'pending', updatedAt: Date.now(),
  };
  if (this._publicationJournal && !existingPublication) {
    try {
      publication = await this._publicationJournal.prepare(operationId, owner.id, publication.randomId, publication.ownerFingerprint, peerFingerprint);
      if (publication.ownerId !== owner.id) {
        botPool.releaseEntry(owner);
        owner = await raceCancel(botPool.acquireEntry(publication.ownerId, isCancelled), isCancelled);
      }
      if (publication.peerFingerprint !== peerFingerprint) {
        botPool.releaseEntry(owner);
        throw new Error(`Destino Telegram mudou durante a preparação; recuperação bloqueada: ${operationId}`);
      }
      if (publicationOwnerFingerprint(this, owner) !== publication.ownerFingerprint) {
        botPool.releaseEntry(owner);
        throw new Error(`Identidade da conta Telegram mudou durante a preparação; recuperação bloqueada: ${operationId}`);
      }
    } catch (error) {
      botPool.releaseEntry(owner);
      throw error;
    }
  }

  const uploadViaOwner = async (entry: BotPoolEntry): Promise<TgMessage> => {
    // Persist the selected account before any part upload or SendMedia RPC.
    // A retry of this operation must never rotate to another Telegram account.
    // Resolve o peer do bot ANTES das partes: subir 4000 chunks e só no fim
    // descobrir que a sessão do bot não resolve o canal desperdiça o upload.
    // O resolvePeerForBot devolve o peer primário como fallback legítimo
    // (quem decide é o sendFile do bot) — falha cedo só quando o próprio
    // resolve lança ou devolve nada para um peer presente (mesma rota
    // BOT_ADMIN_ERR_RE que desabilita o bot e retenta via primary).
    const ownerWaitTimeoutMs = Math.max(10, Number(this.tuning?.partSendTimeoutMs) || PART_SEND_TIMEOUT_MS);
    const targetPeer = await resolveOwnerPeer(entry, this._botSessionManagerFor(), peer, isCancelled, ownerWaitTimeoutMs);
    if (!entry.isPrimary && peer && targetPeer == null) {
      throw Object.assign(new Error('CHANNEL_PRIVATE: peer do canal nao resolvido na sessao do bot'), { errorMessage: 'CHANNEL_PRIVATE' });
    }
    const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats, isCancelled, waitForTransfer, entry);
    if (handle && this._publicationJournal && this._partCheckpointStore?.shouldTrack(size) && !publication.partCheckpoint) {
      const uploadedFileId = (handle as { id?: { toString(): string } }).id;
      if (uploadedFileId) {
        const dcId = Number((entry.client as { session?: { dcId?: number } } | undefined)?.session?.dcId ?? this.getDcId() ?? 0) || 0;
        publication = await this._publicationJournal.attachPartCheckpoint(publication, { fileId: uploadedFileId.toString(), ownerId: entry.id, dcId });
      }
    }
    if (waitForTransfer) await waitForTransfer();
    if (isCancelled && isCancelled()) throw abortUploadError();
    if (!handle) {
      await this._uploadByteBucketFor().consume(size);
      if (waitForTransfer) await waitForTransfer();
      if (isCancelled && isCancelled()) throw abortUploadError();
      const client = entry.client ?? this.client;
      const handle = await client.uploadFile({
        file: new CustomFile(name, size, localPath), workers: entry.pool.laneCount,
        onProgress: onProgress ? (p: number) => onProgress(Number(p), entry.name) : undefined,
        progressCallback: onProgress ? (p: number) => onProgress(Number(p), entry.name) : undefined,
      });
      return this._sendMedia(targetPeer, handle, cap, name, publication, isCancelled, waitForTransfer, entry, entities);
    }
    return this._sendMedia(targetPeer, handle, cap, name, publication, isCancelled, waitForTransfer, entry, entities);
  };

  const tMedia = Date.now();
  let msg: TgMessage;
  let ownerReleased = false;
  try {
    msg = await uploadViaOwner(owner);
  } catch (err) {
    botPool.releaseEntry(owner);
    ownerReleased = true;
    const errText = extractTelegramErrorText(err);
    if (owner.isPrimary || (err as { isMediaCommitAmbiguous?: boolean })?.isMediaCommitAmbiguous || !BOT_ADMIN_ERR_RE.test(errText)) throw err;
    if (this._publicationJournal) publication = await this._publicationJournal.changeOwner(publication, 'primary', publicationOwnerFingerprint(this, botPool.primaryEntry()));
    botPool.disableBot(owner.id, errText);
    const primary = botPool.acquirePrimaryEntry();
    try { msg = await uploadViaOwner(primary); } finally { botPool.releaseEntry(primary); }
  } finally {
    if (!ownerReleased) botPool.releaseEntry(owner);
  }
  const mediaMs = Date.now() - tMedia;
  const totalMs = Date.now() - t0;
  const mb = size / 1048576;
  const rate = totalMs > 0 ? mb / (totalMs / 1000) : 0;
  this.log(`Upload ${name}: ${mb.toFixed(1)} MB em ${(totalMs / 1000).toFixed(1)}s (${rate.toFixed(2)} MB/s) — partes ${stats.partCount || '?'}x${(stats.partSize || 0) / KB}KiB em ${((stats.partesMs || 0) / 1000).toFixed(1)}s, mídia ${(mediaMs / 1000).toFixed(1)}s, flood ${stats.floods || 0}x${((stats.floodMs || 0) / 1000).toFixed(1)}s, reenvios ${stats.reenvios || 0}`);
  this._msgCache.set(`${partCacheScope(ref)}:${msg.id}`, { msg, at: Date.now() });
  return { msgId: msg.id, size };
};