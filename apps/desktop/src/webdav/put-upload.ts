// PUT phase 2: upload encrypted parts to Telegram with persistent checkpoint resume and rollback.
import fs = require('node:fs');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import { baseOf, partTag } from '../index-store';
import type { IndexPart, ChatRef } from '../index-store';
import { deleteOrphanParts } from './orphans';
import { OrphanDeleteJournal } from './orphan-journal';
import {
  UploadCheckpointStore,
  checkpointPartsToIndexParts,
  type CheckpointPart,
  type UploadCheckpoint,
} from './upload-checkpoint';
import type { DriveContext, ErrorLike, IsCancelledFn, PartProgressState, PutPartMeta, PutState, TransferTracker, UploadSlot } from './types';
import { rebaseTrackerToSent } from './tracker';
import { deriveSendMediaRandomId } from '../telegram/send-media';

function abortError(): Error {
  return Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
}

function lockedError(): Error {
  return Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
}

export function createCheckpointStore(ctx: DriveContext): UploadCheckpointStore {
  const dir = ctx.checkpointDir || path.join(ctx.tmpDir, 'checkpoints');
  return new UploadCheckpointStore(dir);
}

async function readBlockChunk(handle: fs.promises.FileHandle, buf: Buffer, offset: number): Promise<number> {
  let filled = 0;
  while (filled < buf.length) {
    const res = await handle.read(buf, filled, buf.length - filled, offset + filled);
    if (res.bytesRead === 0) break;
    filled += res.bytesRead;
  }
  return filled;
}

async function writeFullBuffer(handle: fs.promises.FileHandle, buf: Buffer): Promise<void> {
  let written = 0;
  while (written < buf.length) {
    const res = await handle.write(buf, written, buf.length - written);
    written += res.bytesWritten;
  }
}

async function reencryptBlockLoop(
  src: fs.promises.FileHandle,
  dst: fs.promises.FileHandle,
  oldKey: Buffer,
  oldFileId: string,
  newKey: Buffer,
  newFileId: string,
  partIndex: number,
): Promise<void> {
  const readBuf = Buffer.allocUnsafe(cryptoMod.ENC_BLOCK_SIZE);
  let offset = 0;
  let blockIndex = 0;
  for (;;) {
    const bytesRead = await readBlockChunk(src, readBuf, offset);
    if (bytesRead === 0) break;
    const encBlock = readBuf.subarray(0, bytesRead);
    const plain = cryptoMod.decryptBlock(oldKey, encBlock, { fileId: oldFileId, partIndex, blockIndex });
    const reenc = cryptoMod.encryptBlock(newKey, plain, {
      fileId: newFileId,
      partIndex,
      blockIndex,
      plainLen: plain.length,
    });
    await writeFullBuffer(dst, reenc);
    offset += bytesRead;
    blockIndex += 1;
  }
}

async function reencryptPartFile(
  filePath: string,
  oldKey: Buffer,
  oldFileId: string,
  newKey: Buffer,
  newFileId: string,
  partIndex: number,
  log: (...args: unknown[]) => void,
): Promise<void> {
  const tmpPath = `${filePath}.reenc`;
  const src = await fs.promises.open(filePath, 'r');
  const dst = await fs.promises.open(tmpPath, 'w', 0o600);
  try {
    await reencryptBlockLoop(src, dst, oldKey, oldFileId, newKey, newFileId, partIndex);
  } catch (err) {
    await src.close().catch(() => {});
    await dst.close().catch(() => {});
    await fs.promises.rm(tmpPath, { force: true }).catch((rmError) => {
      log('Não consegui remover temporário .reenc:', tmpPath, (rmError as ErrorLike).message);
    });
    throw err;
  }
  await src.close();
  await dst.close();
  await fs.promises.rename(tmpPath, filePath);
}

async function reencryptPendingParts(
  state: PutState,
  targetFileId: string,
  targetFileKey: Buffer,
  startIndex: number,
  isCancelled: IsCancelledFn,
  log: (...args: unknown[]) => void,
): Promise<void> {
  for (let i = startIndex; i < state.partsMeta.length; i++) {
    if (isCancelled()) throw abortError();
    const pt = state.partsMeta[i];
    if (pt.plainSize === 0 || pt.encSize === 0) continue;
    await reencryptPartFile(pt.filePath, state.fileKey, state.fileId, targetFileKey, targetFileId, pt.partIndex, log);
  }
}

async function recordStalePartsOrThrow(ctx: DriveContext, store: UploadCheckpointStore, staleParts: readonly IndexPart[]): Promise<void> {
  try {
    await new OrphanDeleteJournal(store.checkpointDir, ctx.log).record(staleParts);
  } catch (err) {
    ctx.log('Não consegui jornalizar checkpoint stale:', (err as ErrorLike).message);
    throw err;
  }
}

async function discardJournaledStalePartsBestEffort(ctx: DriveContext, store: UploadCheckpointStore, staleParts: readonly IndexPart[], failedParts: readonly IndexPart[]): Promise<void> {
  try {
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    const succeededParts = staleParts.filter((part) => !failedTags.has(partTag(part)));
    await new OrphanDeleteJournal(store.checkpointDir, ctx.log).discard(succeededParts);
  } catch (err) {
    ctx.log('Não consegui atualizar o journal de órfãos:', (err as ErrorLike).message);
  }
}

async function dropStaleCheckpoint(ctx: DriveContext, store: UploadCheckpointStore, checkpoint: UploadCheckpoint): Promise<void> {
  const staleParts = checkpointPartsToIndexParts(checkpoint);
  if (staleParts.length === 0) {
    await store.remove(checkpoint.reqPath);
    return;
  }
  await recordStalePartsOrThrow(ctx, store, staleParts);
  if (ctx.storage && typeof ctx.storage.deleteMessages === 'function') {
    const failedParts = await deleteOrphanParts(ctx.storage, ctx.index, ctx.log, staleParts);
    await discardJournaledStalePartsBestEffort(ctx, store, staleParts, failedParts);
  }
  await store.remove(checkpoint.reqPath);
}

async function verifyResumedPartsExist(
  ctx: DriveContext,
  existing: UploadCheckpoint,
  fallbackRef: ChatRef | null,
): Promise<boolean> {
  if (!existing.parts.length || typeof ctx.storage?.messagesExist !== 'function') return true;
  const resumedParts = checkpointPartsToIndexParts(existing);
  for (const group of groupPartsByChat(resumedParts, fallbackRef ?? existing.ref ?? null)) {
    const exists = await ctx.storage.messagesExist(group.chat, group.ids);
    if (!Array.isArray(exists) || exists.length !== group.ids.length || exists.some((ok) => !ok)) {
      return false;
    }
  }
  return true;
}

async function prepareResumeOrCleanStale(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  store: UploadCheckpointStore,
  masterKey: Buffer,
  isCancelled: IsCancelledFn,
): Promise<void> {
  const existing = await store.load(reqPath);
  if (!existing) return;
  if ((existing.publicationVersion ?? 0) < 1 && existing.parts.length < state.partsMeta.length) {
    throw Object.assign(
      new Error('Checkpoint legado sem identidade SendMedia: retomada automática bloqueada para evitar mensagem duplicada.'),
      { code: 'ELEGACY_PUBLICATION_UNKNOWN' },
    );
  }
  const resumedKey = store.validateMatch(existing, {
    reqPath,
    totalPlain: state.totalPlain,
    partSizeMib: state.partSizeMib,
    contentSha256: state.contentSha256,
    ref: state.ref,
    partsMeta: state.partsMeta,
    masterKey,
  });
  if (!resumedKey) {
    await dropStaleCheckpoint(ctx, store, existing);
    return;
  }
  let remoteValid = false;
  try {
    remoteValid = await verifyResumedPartsExist(ctx, existing, state.ref);
  } catch (err) {
    resumedKey.fill(0);
    throw err;
  }
  if (!remoteValid) {
    ctx.log(`[put] checkpoint stale: partes ausentes no Telegram para ${reqPath}; descartando retomada.`);
    resumedKey.fill(0);
    await dropStaleCheckpoint(ctx, store, existing);
    return;
  }
  try {
    await reencryptPendingParts(state, existing.fileId, resumedKey, existing.parts.length, isCancelled, ctx.log);
  } catch (err) {
    resumedKey.fill(0);
    throw err;
  }
  state.fileKey.fill(0);
  state.fileId = existing.fileId;
  state.fileKey = resumedKey;
  state.wrappedKey = existing.wrappedKey;
  state.uploadedParts = checkpointPartsToIndexParts(existing);
  state.pendingPublication = existing.pendingPublication;
  state.publicationState = existing.publicationState;
  // A confirmed SendMedia response may have reached disk before the part list
  // was committed. Promote that witness into the durable part list on restart.
  const confirmed = state.publicationState;
  if (confirmed?.status === 'confirmed' && confirmed.msgId && confirmed.partIndex === state.uploadedParts.length) {
    const meta = state.partsMeta[confirmed.partIndex];
    if (!meta) throw Object.assign(new Error('Journal confirmado aponta para uma parte inexistente.'), { code: 'ECHECKPOINTCORRUPT' });
    const recoveredPart: IndexPart = { msgId: confirmed.msgId, size: meta.plainSize, encSize: meta.encSize };
    if (state.ref) Object.assign(recoveredPart, { chat: state.ref, dono: true });
    state.uploadedParts.push(recoveredPart);
    state.publicationState = { ...confirmed, status: 'committed' };
    delete state.pendingPublication;
    await store.save(buildCheckpointPayload(reqPath, state));
  }
}

function sumUploadedEncBytes(partsMeta: readonly PutPartMeta[], count: number): number {
  let total = 0;
  for (let i = 0; i < count && i < partsMeta.length; i++) {
    total += partsMeta[i].encSize;
  }
  return total;
}

function toCheckpointParts(parts: readonly IndexPart[], partsMeta: readonly PutPartMeta[]): CheckpointPart[] {
  return parts.map((part, idx) => {
    const entry: CheckpointPart = {
      partIndex: idx,
      msgId: part.msgId,
      plainSize: part.size ?? partsMeta[idx]?.plainSize ?? 0,
      encSize: part.encSize ?? partsMeta[idx]?.encSize ?? 0,
    };
    if (part.chat) entry.chat = part.chat;
    return entry;
  });
}

function buildCheckpointPayload(reqPath: string, state: PutState): UploadCheckpoint {
  return {
    v: 1,
    publicationVersion: 1,
    reqPath,
    totalPlain: state.totalPlain,
    partSizeMib: state.partSizeMib,
    contentSha256: state.contentSha256,
    fileId: state.fileId,
    wrappedKey: state.wrappedKey!,
    ref: state.ref,
    parts: toCheckpointParts(state.uploadedParts, state.partsMeta),
    ...(state.pendingPublication ? { pendingPublication: { ...state.pendingPublication } } : {}),
    ...(state.publicationState ? { publicationState: { ...state.publicationState } } : {}),
  };
}

type PartRetryOutcome = 'retry' | 'cancelled' | 'timeout';

interface PartRetryGate {
  pending: { partIndex: number; settle: (outcome: PartRetryOutcome) => void } | null;
}

// Below the CfApi bridge idle timeout (120s): a longer park would be cancelled
// by the client and lose the checkpoint-preserving abort semantics.
const PART_RETRY_PARK_MS_DEFAULT = 90_000;

function registerUploadControl(ctx: DriveContext, tracker: TransferTracker, slot: { setManualPause(p: boolean): boolean }, isCancelled: IsCancelledFn, gate: PartRetryGate): void {
  ctx.registerTransferControl(tracker.id, {
    pause: () => {
      if (slot.setManualPause(true)) ctx.onActivity();
      return true;
    },
    resume: () => {
      if (slot.setManualPause(false)) ctx.onActivity();
      return true;
    },
    cancel: () => {
      if (typeof isCancelled.cancel === 'function') isCancelled.cancel();
    },
    retryPart: (partIndex: number) => {
      const pending = gate.pending;
      if (!pending || pending.partIndex !== partIndex) return false;
      gate.pending = null;
      pending.settle('retry');
      return true;
    },
  });
}

async function runUploadWithSlot(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  slot: UploadSlot,
  isCancelled: IsCancelledFn,
  tracker: TransferTracker,
  queuedManualPaused: boolean,
): Promise<{ id: string; started: number }> {
  slot.tracker = tracker;
  let releaseOperationLock: (() => Promise<void>) | null = null;
  state.progressStage?.('preparing');
  try {
    if (isCancelled()) throw abortError();
    const masterKey = ctx.getMasterKey();
    if (!masterKey || ctx.getVaultEpoch() !== state.startEpoch) throw lockedError();

    const store = createCheckpointStore(ctx);
    releaseOperationLock = await store.acquireOperationLock(reqPath);
    state.ref = ctx.hooks.channelFor ? await ctx.hooks.channelFor(reqPath) : null;
    if (isCancelled()) throw abortError();
    await prepareResumeOrCleanStale(ctx, reqPath, state, store, masterKey, isCancelled);
    if (isCancelled()) throw abortError();
    if (!state.wrappedKey) {
      throw Object.assign(new Error(`Não consegui persistir a identidade de publicação para ${reqPath}: wrappedKey ausente.`), { code: 'ECHECKPOINT' });
    }
    // Persist the fileId before the first SendMedia RPC. It becomes the stable
    // operation identity from which every part randomId is derived; a crash
    // after remote acceptance but before the part checkpoint can then retry
    // with the same Telegram identity instead of publishing a duplicate.
    try {
      await store.save(buildCheckpointPayload(reqPath, state));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw Object.assign(new Error(`Não consegui persistir a intenção de publicação para ${reqPath}: ${detail}`), { code: (err as ErrorLike)?.code ?? 'ECHECKPOINT' });
    }

    if (isCancelled()) throw abortError();
    tracker.partsState = initPartsState(state);
    // Single-tracker reuse: recvAt.manualPaused is the same object (no-op);
    // slot coming from send-admission is granted unpaused by construction.
    if (state.recvAt.manualPaused || queuedManualPaused) slot.setManualPause(true);
    if (!slot.paused) { tracker.paused = false; tracker.manualPaused = false; }
    if (slot.paused) {
      tracker.paused = true;
      tracker.manualPaused = slot.manualPaused;
      tracker.speedBps = 0;
      ctx.onActivity();
    }
    const partRetryGate: PartRetryGate = { pending: null };
    registerUploadControl(ctx, tracker, slot, isCancelled, partRetryGate);
    const waitIfPaused = async (): Promise<void> => {
      await slot.waitIfPaused(isCancelled);
      if (isCancelled()) return;
      const connectivityPaused = ctx.isConnectivityAvailable?.() === false;
      if (connectivityPaused) {
        tracker.connectivityPaused = true;
        tracker.paused = true;
        tracker.manualPaused = slot.manualPaused;
        tracker.speedBps = 0;
        ctx.onActivity();
      }
      try {
        await ctx.waitForConnectivity?.(isCancelled);
      } finally {
        if (connectivityPaused) {
          tracker.connectivityPaused = false;
          tracker.paused = slot.paused;
          tracker.manualPaused = slot.manualPaused;
          ctx.onActivity();
        }
      }
      await slot.waitIfPaused(isCancelled);
    };
    // Boreal window: stay 'queued' through prep (channelFor/checkpoint resume);
    // clear only at the send edge so telemetry never counts prep as active.
    // P4: send edge tambem limpa qualquer phase residual — a partir daqui e
    // envio real, nunca preparacao (inclusive retomada apos prep longo).
    delete tracker.phase;
    tracker.queued = false;
    state.progressStage?.('uploading');
    ctx.onActivity();
    await sendPartsSequentially(ctx, reqPath, state, store, tracker, isCancelled, waitIfPaused, partRetryGate, slot);
    return { id: tracker.id, started: tracker.started };
  } catch (err) {
    tracker.error = err instanceof Error ? err.message : String(err);
    ctx.onActivity();
    throw err;
  } finally {
    await releaseOperationLock?.();
    slot.tracker = null;
    ctx._untrack(tracker);
  }
}

function registerQueuedUploadControl(ctx: DriveContext, tracker: TransferTracker, isCancelled: IsCancelledFn, setQueuedManualPaused: (paused: boolean) => void): void {
  ctx.registerTransferControl(tracker.id, {
    pause: () => {
      setQueuedManualPaused(true);
      tracker.paused = true;
      tracker.manualPaused = true;
      tracker.speedBps = 0;
      ctx.onActivity();
      return true;
    },
    resume: () => {
      setQueuedManualPaused(false);
      tracker.paused = false;
      tracker.manualPaused = false;
      ctx.onActivity();
      return true;
    },
    cancel: () => {
      if (typeof isCancelled.cancel === 'function') isCancelled.cancel();
    },
  });
}

export async function acquireUploadSlot(ctx: DriveContext, isCancelled: IsCancelledFn): Promise<UploadSlot> {
  const slotPromise = ctx.uploads.acquire();
  const onCancel = isCancelled.onCancel;
  if (typeof onCancel !== 'function') return slotPromise;
  return new Promise<UploadSlot>((resolve, reject) => {
    let settled = false;
    let offCancel: (() => void) | null = null;
    const settleWithSlot = (slot: UploadSlot): void => {
      if (settled) return;
      settled = true;
      if (offCancel) offCancel();
      resolve(slot);
    };
    offCancel = onCancel(() => {
      if (settled) return;
      settled = true;
      // Drop the queued waiter now so pool telemetry reflects the cancellation;
      // a grant already in flight still returns its slot straight to the pool.
      if (!ctx.uploads.removeQueuedWaiter(slotPromise)) {
        void slotPromise.then((lateSlot) => ctx.uploads.release(lateSlot)).catch(() => {});
      }
      reject(abortError());
    });
    void slotPromise.then(settleWithSlot);
  });
}

export async function uploadEncryptedParts(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  isCancelled: IsCancelledFn,
  preAcquiredSlot?: UploadSlot,
): Promise<{ id: string; started: number }> {
  // One tracker per PUT: handlePut already created recvAt (recebendo ->
  // aguardando-cripto -> send-paused); reuse it as the upload tracker instead
  // of minting a second 'enviando' object (badge/telemetry never double-count).
  const tracker = state.uploadTracker ?? ctx._track('enviando', baseOf(reqPath), state.totalEnc, reqPath);
  // P4 FaseStale: TODA entrada na fase 2 limpa phase de preparacao,
  // reutilizado ou nao. O delete de aaedee9 so rodava no ramo
  // state.uploadTracker; um tracker reusado via _track (chamadas diretas/
  // legadas) herdava phase='recebendo' e a fase 2 inteira projetava roxa.
  delete tracker.phase;
  if (state.uploadTracker) {
    tracker.type = 'enviando';
    tracker.total = state.totalEnc;
    // Fix %: o done da fase 1 (teto de preparação) NÃO é enviado — rebaseia
    // p/ o sent retomado (checkpoint) ou 0 antes do 1º set de envio.
    rebaseTrackerToSent(tracker, sumUploadedEncBytes(state.partsMeta, state.uploadedParts.length));
  }
  tracker.queued = true;
  tracker.partsState = initPartsState(state);
  let queuedManualPaused = false;
  registerQueuedUploadControl(ctx, tracker, isCancelled, (paused) => { queuedManualPaused = paused; });
  let slot: UploadSlot;
  if (preAcquiredSlot) {
    // Ownership transferred from handlePut's send-admission: this path owns
    // the single release (finally below); handlePut nulls its slot after
    // the handoff so its finally release is a no-op. Exactly 1 release call.
    slot = preAcquiredSlot;
    // Boreal: queued stays true through prep; runUploadWithSlot clears at send edge.
    try {
      return await runUploadWithSlot(ctx, reqPath, state, slot, isCancelled, tracker, queuedManualPaused);
    } catch (err) {
      // runUploadWithSlot finally already untracked once; membership check
      // keeps exactly-1x when the same tracker is reused (handlePut recvAt).
      if (ctx.active?.has?.(tracker.id)) ctx._untrack(tracker);
      throw err;
    } finally {
      ctx.uploads.release(slot);
    }
  }
  try {
    slot = await acquireUploadSlot(ctx, isCancelled);
  } catch (err) {
    tracker.error = err instanceof Error ? err.message : String(err);
    ctx.onActivity();
    ctx._untrack(tracker);
    throw err;
  }
  tracker.queued = false;
  try {
    return await runUploadWithSlot(ctx, reqPath, state, slot, isCancelled, tracker, queuedManualPaused);
  } finally {
    ctx.uploads.release(slot);
  }
}

function initPartsState(state: PutState): PartProgressState[] {
  const totalParts = state.partsMeta.length;
  return state.partsMeta.map((pt, idx) => {
    const resumed = state.uploadedParts[idx];
    if (resumed) {
      return {
        partIndex: pt.partIndex,
        totalParts,
        plainSize: pt.plainSize,
        doneBytes: pt.plainSize,
        status: 'done',
        msgId: resumed.msgId,
      };
    }
    return {
      partIndex: pt.partIndex,
      totalParts,
      plainSize: pt.plainSize,
      doneBytes: 0,
      status: 'pending',
    };
  });
}

function isRetryableConnectivityFailure(error: unknown): boolean {
  const failure = error as { code?: string; message?: string; isPartTimeout?: boolean; isMediaCommitAmbiguous?: boolean } | null;
  if (!failure || failure.isMediaCommitAmbiguous) return false;
  if (failure.isPartTimeout) return true;
  const code = String(failure.code || '').toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'EPIPE'].includes(code)) return true;
  return /network is unreachable|host is unreachable|connection reset|connection refused|socket hang up|timed out|timeout|temporary failure in name resolution/i.test(String(failure.message || ''));
}

export function isTransientUploadServerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const failure = error as { statusCode?: unknown; status?: unknown; code?: unknown; errorMessage?: unknown; isMediaCommitAmbiguous?: unknown };
  if (failure.isMediaCommitAmbiguous === true) return false;
  const applicationCode = String(failure.code ?? '').toUpperCase();
  if (applicationCode === 'EUPLOADOWNERUNAVAILABLE') return false;
  const status = Number(failure.statusCode ?? failure.status ?? failure.code ?? 0);
  if (status >= 500 && status <= 599) return true;
  return /INTERNAL_SERVER_ERROR|SERVER_ERROR|RPC_CALL_FAIL/i.test(String(failure.errorMessage ?? ''));
}

async function waitTransientRetry(ms: number, isCancelled: IsCancelledFn): Promise<void> {
  if (isCancelled()) throw abortError();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { offCancel?.(); resolve(); }, ms);
    const offCancel = typeof isCancelled.onCancel === 'function'
      ? isCancelled.onCancel(() => { clearTimeout(timer); reject(abortError()); })
      : null;
  });
}

function canParkPartRetry(ctx: DriveContext, state: PutState, isCancelled: IsCancelledFn, error: unknown): boolean {
  const failure = error as { isMediaCommitAmbiguous?: boolean; code?: unknown } | null;
  if (failure?.isMediaCommitAmbiguous || failure?.code === 'EUPLOADOWNERUNAVAILABLE') return false;
  if (ctx.allowPartRetryPark !== true) return false;
  if (isCancelled()) return false;
  if (ctx.getVaultEpoch() !== state.startEpoch || !ctx.getMasterKey()) return false;
  return true;
}

function waitForPartRetry(
  ctx: DriveContext,
  partIndex: number,
  isCancelled: IsCancelledFn,
  gate: PartRetryGate,
): Promise<PartRetryOutcome> {
  return new Promise<PartRetryOutcome>((resolve) => {
    let settled = false;
    let offCancel: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (outcome: PartRetryOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (offCancel) offCancel();
      if (gate.pending && gate.pending.partIndex === partIndex) gate.pending = null;
      resolve(outcome);
    };
    const parkMs = ctx.partRetryParkMs && ctx.partRetryParkMs > 0 ? ctx.partRetryParkMs : PART_RETRY_PARK_MS_DEFAULT;
    // Sem unref: este timer é o caminho de resolução do promise awaitado
    // (timeout). Com unref, o processo pode encerrar com o park pendente
    // e o runner cancela os testes seguintes (cancelledByParent).
    timer = setTimeout(() => settle('timeout'), parkMs);
    gate.pending = { partIndex, settle };
    if (typeof isCancelled.onCancel === 'function') {
      offCancel = isCancelled.onCancel(() => settle('cancelled'));
    }
  });
}

async function sendOnePartWithRetryPark(
  ctx: DriveContext,
  reqPath: string,
  store: UploadCheckpointStore,
  state: PutState,
  pt: PutPartMeta,
  partEntry: PartProgressState | undefined,
  tracker: TransferTracker,
  sentBeforePart: number,
  isCancelled: IsCancelledFn,
  waitIfPaused: () => Promise<void>,
  gate: PartRetryGate,
  slot: UploadSlot,
): Promise<{ msgId: number; size: number }> {
  const partName = `${state.fileId}.p${pt.partIndex}.bin`;
  let serverRetries = 0;
  for (;;) {
    state.progressStage?.('uploading');
    if (partEntry) {
      partEntry.status = 'uploading';
      partEntry.doneBytes = 0;
      delete partEntry.error;
      ctx.onActivity();
    }
    try {
      if (state.pendingPublication && state.pendingPublication.partIndex !== pt.partIndex) {
        throw Object.assign(new Error('Identidade pendente de publicação não corresponde à próxima parte.'), { code: 'ECHECKPOINT' });
      }
      const preferredOwnerId = state.pendingPublication?.partIndex === pt.partIndex
        ? state.pendingPublication.ownerId
        : undefined;
      const randomId = deriveSendMediaRandomId(state.fileId, pt.partIndex);
      const onOwnerSelected = async (ownerId: string): Promise<void> => {
        state.pendingPublication = { partIndex: pt.partIndex, ownerId };
        const previous = state.publicationState;
        if (!previous || previous.partIndex !== pt.partIndex || previous.randomId !== randomId) {
          state.publicationState = { status: 'prepared', partIndex: pt.partIndex, randomId, ownerId };
        } else {
          state.publicationState = { ...previous, ownerId };
        }
        await store.save(buildCheckpointPayload(reqPath, state));
      };
      const onPublicationState = async (status: 'sending' | 'unknown' | 'confirmed', msgId?: number): Promise<void> => {
        const previous = state.publicationState;
        if (!previous || previous.partIndex !== pt.partIndex || previous.randomId !== randomId) {
          throw Object.assign(new Error('Journal de publicação ausente antes do RPC SendMedia.'), { code: 'ECHECKPOINT' });
        }
        state.publicationState = {
          ...previous,
          status,
          ...(msgId !== undefined ? { msgId } : {}),
        };
        if (status !== 'confirmed') delete state.publicationState.msgId;
        await store.save(buildCheckpointPayload(reqPath, state));
      };
      return await ctx.storage!.uploadFile(
        pt.filePath,
        partName,
        '',
        (frac, botName) => {
          if (botName) tracker.botName = botName;
          if (partEntry) {
            partEntry.doneBytes = Math.min(pt.plainSize, Math.round(frac * pt.plainSize));
          }
          tracker.set(sentBeforePart + Math.round(frac * pt.encSize));
          // Callback do Telegram sinaliza subparte MTProto realmente enviada.
          // Não substitui progressAck: checkpoint só é confirmado após store.save.
          state.progressActivity?.(pt.partIndex, state.partsMeta.length, frac);
        },
        state.ref,
        isCancelled,
        waitIfPaused,
        randomId,
        preferredOwnerId,
        onOwnerSelected,
        onPublicationState,
        `${state.fileId}:part:${pt.partIndex}`,
      );
    } catch (err) {
      const errMsg = (err as ErrorLike).message || String(err);
      ctx.log(`Falha no envio da parte ${pt.partIndex} (${pt.encSize} B cifrados): ${errMsg}`);
      if (partEntry) {
        partEntry.status = 'error';
        partEntry.error = errMsg;
        ctx.onActivity();
      }
      if (ctx.isConnectivityAvailable?.() === false && isRetryableConnectivityFailure(err) && ctx.waitForConnectivity) {
        ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} conectividade=offline decisao=aguardar-reconexao-e-retomar`);
        state.progressStage?.('paused');
        if (partEntry) {
          partEntry.status = 'pending';
          delete partEntry.error;
        }
        tracker.connectivityPaused = true;
        tracker.paused = true;
        tracker.manualPaused = slot.manualPaused;
        tracker.speedBps = 0;
        ctx.onActivity();
        try {
          await ctx.waitForConnectivity(isCancelled);
        } finally {
          tracker.connectivityPaused = false;
          tracker.paused = slot.paused;
          tracker.manualPaused = slot.manualPaused;
          ctx.onActivity();
        }
        continue;
      }
      if (isTransientUploadServerError(err)) {
        serverRetries += 1;
        if (serverRetries <= 8) {
          const retryAfterMs = Math.min(60_000, Math.max(0, Number((err as { retryAfterMs?: number })?.retryAfterMs) || 0));
          const backoffMs = Math.min(15_000, 500 * (2 ** (serverRetries - 1))) + Math.floor(Math.random() * 250);
          const delayMs = Math.max(backoffMs, retryAfterMs);
          ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} HTTP 5xx tentativa=${serverRetries}/8 decisao=retry-automatico espera=${delayMs}ms erro=${errMsg}`);
          if (partEntry) {
            partEntry.status = 'pending';
            delete partEntry.error;
            ctx.onActivity();
          }
          await waitTransientRetry(delayMs, isCancelled);
          await waitIfPaused();
          continue;
        }
        ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} HTTP 5xx decisao=pendente-apos-limite tentativas=${serverRetries} erro=${errMsg}`);
        throw err;
      }
      if (!canParkPartRetry(ctx, state, isCancelled, err)) {
        ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} decisao=throw-sem-park erro=${errMsg}`);
        throw err;
      }
      ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} retry-park entrada (aguarda clique/timeout/cancel) erro=${errMsg}`);
      state.progressStage?.('retry-park');
      const outcome = await waitForPartRetry(ctx, pt.partIndex, isCancelled, gate);
      ctx.log(`[put] parte=${pt.partIndex} uploadId=${tracker.id} retry-park saida outcome=${outcome}`);
      if (outcome === 'cancelled') throw abortError();
      if (outcome === 'timeout') throw err;
    }
  }
}

async function sendPartsSequentially(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  store: UploadCheckpointStore,
  tracker: TransferTracker,
  isCancelled: IsCancelledFn,
  waitIfPaused: () => Promise<void>,
  gate: PartRetryGate,
  slot: UploadSlot,
): Promise<void> {
  const startIndex = state.uploadedParts.length;
  let sent = sumUploadedEncBytes(state.partsMeta, startIndex);
  if (sent > 0) {
    rebaseTrackerToSent(tracker, sent);
  }
  const partsState = tracker.partsState || initPartsState(state);
  tracker.partsState = partsState;

  for (let i = startIndex; i < state.partsMeta.length; i++) {
    const pt = state.partsMeta[i];
    const partEntry = partsState[i];
    state.progressStage?.('paused');
    await waitIfPaused();
    state.progressStage?.('uploading');
    if (isCancelled()) throw abortError();
    if (ctx.getVaultEpoch() !== state.startEpoch || !ctx.getMasterKey()) throw lockedError();
    if (pt.plainSize === 0 || pt.encSize === 0) continue;

    const res = await sendOnePartWithRetryPark(ctx, reqPath, store, state, pt, partEntry, tracker, sent, isCancelled, waitIfPaused, gate, slot);
    sent += pt.encSize;
    if (partEntry) {
      partEntry.status = 'done';
      partEntry.doneBytes = pt.plainSize;
      partEntry.msgId = res.msgId;
      ctx.onActivity();
    }
    ctx.log(`Parte ${pt.partIndex} enviada: msgId=${res.msgId} plain=${pt.plainSize} B enc=${pt.encSize} B`);
    const publication = state.publicationState;
    state.publicationState = {
      status: 'committed',
      partIndex: pt.partIndex,
      randomId: publication?.partIndex === pt.partIndex ? publication.randomId : deriveSendMediaRandomId(state.fileId, pt.partIndex),
      ownerId: publication?.partIndex === pt.partIndex ? publication.ownerId : state.pendingPublication?.ownerId ?? 'primary',
      msgId: res.msgId,
    };
    delete state.pendingPublication;
    const entry: IndexPart = { msgId: res.msgId, size: pt.plainSize, encSize: pt.encSize };
    if (state.ref) Object.assign(entry, { chat: state.ref, dono: true });
    state.uploadedParts.push(entry);
    // H5: sem checkpoint persistido, a parte enviada fica sem testemunha e
    // o retry a reenvia (duplicação/órfã). Falha de persistência interrompe
    // o envio aqui — erro não-cancel, fora do rollback de handlePutFailure.
    // R2 (#154): payload sem wrappedKey (estado parcial de teste/sem-confirmação
    // de chave) não é erro de disco — rejeita com erro nomeado do save, nunca
    // com TypeError interno de serializeCheckpoint vazando cru.
    if (!state.wrappedKey) {
      const named = new Error(`Não consegui salvar checkpoint da parte ${pt.partIndex} enviada para ${reqPath} (msgId=${res.msgId}): estado sem chave do arquivo (wrappedKey ausente).`);
      ctx.log(`[put] checkpoint-save-falhou parte=${pt.partIndex} msgId=${res.msgId} path=${reqPath} code=ECHECKPOINT causa=${named.message}`);
      throw Object.assign(named, { code: 'ECHECKPOINT' });
    }
    try {
      await store.save(buildCheckpointPayload(reqPath, state));
      if (ctx.storage?.completePublication) {
        await ctx.storage.completePublication(`${state.fileId}:part:${pt.partIndex}`).catch((cleanupError: unknown) => {
          ctx.log(`[put] publication-journal-cleanup-pending operationId=${state.fileId}:part:${pt.partIndex} erro=${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const code = (err as ErrorLike)?.code ?? 'ECHECKPOINT';
      const named = new Error(`Não consegui salvar checkpoint da parte ${pt.partIndex} enviada para ${reqPath} (msgId=${res.msgId}): ${detail}`);
      ctx.log(`[put] checkpoint-save-falhou parte=${pt.partIndex} msgId=${res.msgId} path=${reqPath} code=${String(code)} causa=${detail}`);
      throw Object.assign(named, { code });
    }
    // Ressalva A (Watchtower): ack = parte PERSISTIDA. Só depois do save
    // concluir o bridge renova o idle — save falho não renova nada.
    // Ressalva B: handle por-request em state (nunca ctx compartilhado).
    state.progressAck?.(pt.partIndex, state.partsMeta.length);
  }
}

function groupPartsByChat(
  uploadedParts: IndexPart[],
  fallbackRef: ChatRef | null,
): Array<{ chat: ChatRef | null; ids: number[]; parts: IndexPart[] }> {
  const groups = new Map<string, { chat: ChatRef | null; ids: number[]; parts: IndexPart[] }>();
  for (const part of uploadedParts) {
    const targetChat = part.chat ?? fallbackRef ?? null;
    const key = targetChat ? JSON.stringify(targetChat) : '';
    const existing = groups.get(key) ?? { chat: targetChat, ids: [], parts: [] };
    existing.ids.push(part.msgId);
    existing.parts.push(part);
    groups.set(key, existing);
  }
  return [...groups.values()];
}

export async function rollbackUploadedParts(ctx: DriveContext, uploadedParts: IndexPart[], ref: ChatRef | null): Promise<IndexPart[]> {
  if (!uploadedParts.length) return [];
  if (typeof ctx.storage?.deleteMessages !== 'function') return [...uploadedParts];
  const failedParts: IndexPart[] = [];
  for (const group of groupPartsByChat(uploadedParts, ref)) {
    try {
      await ctx.storage.deleteMessages(group.ids, group.chat);
    } catch (err) {
      ctx.log('Não consegui apagar partes enviadas', (err as ErrorLike).message);
      // Scope the failure to this group's own parts: filtering by msgId alone
      // would also retain parts of other chats that share the same msgId.
      failedParts.push(...group.parts);
    }
  }
  return failedParts;
}
