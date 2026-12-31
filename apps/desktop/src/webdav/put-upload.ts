// PUT phase 2: upload encrypted parts to Telegram with persistent checkpoint resume and rollback.
import fs = require('node:fs');
import path = require('node:path');
import { createHash } from 'node:crypto';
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
  type PublicationJournalState,
  type PendingPublicationOwner,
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

async function restoreUnresolvedSchedulerLeases(ctx: DriveContext, store: UploadCheckpointStore): Promise<void> {
  const storage = ctx.storage as (typeof ctx.storage & { _botPoolFor?: () => { restoreReservation?: (ownerId: string, reservationId: string, flowId: string, partIndex: number) => void } }) | null;
  if (!storage || typeof storage._botPoolFor !== 'function') return;
  const unresolved = await store.listUnresolvedPublications();
  if (!unresolved.length) return;
  const botPool = storage._botPoolFor();
  if (typeof botPool.restoreReservation !== 'function') return;
  for (const checkpoint of unresolved) {
    for (const publication of checkpoint.publications) {
      const reservationId = publication.reservationId ?? `recovered-${createHash('sha256').update(`${checkpoint.fileId}:${publication.partIndex}`, 'utf8').digest('hex')}`;
      if (!publication.reservationId) {
        await store.updatePublication(checkpoint.reqPath, { ...publication, reservationId });
      }
      botPool.restoreReservation(publication.ownerId, reservationId, checkpoint.fileId, publication.partIndex);
    }
  }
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
  committedPartIndexes: ReadonlySet<number>,
  isCancelled: IsCancelledFn,
  log: (...args: unknown[]) => void,
): Promise<void> {
  for (const pt of state.partsMeta) {
    if (committedPartIndexes.has(pt.partIndex)) continue;
    if (isCancelled()) throw abortError();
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
    await reencryptPendingParts(state, existing.fileId, resumedKey, new Set(existing.parts.map((part) => part.partIndex)), isCancelled, ctx.log);
  } catch (err) {
    resumedKey.fill(0);
    throw err;
  }
  state.fileKey.fill(0);
  state.fileId = existing.fileId;
  state.fileKey = resumedKey;
  state.wrappedKey = existing.wrappedKey;
  state.committedParts = new Map(existing.parts.map((part) => [part.partIndex, checkpointPartsToIndexParts({ ...existing, parts: [part] })[0]]));
  state.publicationStates = new Map((existing.publications ?? []).map((publication) => [publication.partIndex, publication]));
  state.pendingPublications = new Map((existing.publications ?? []).filter((publication) => publication.status !== 'committed').map((publication) => [publication.partIndex, { partIndex: publication.partIndex, ownerId: publication.ownerId, ...(publication.reservationId ? { reservationId: publication.reservationId } : {}) }]));
  state.pendingPublication = existing.pendingPublication;
  state.publicationState = existing.publicationState;
  syncUploadedParts(state);
  // Promote every confirmed part independently; parallel workers may have committed out of order.
  for (const confirmed of state.publicationStates.values()) {
    if (confirmed.status !== 'confirmed' || !confirmed.msgId) continue;
    const meta = state.partsMeta[confirmed.partIndex];
    if (!meta) throw Object.assign(new Error('Journal confirmado aponta para uma parte inexistente.'), { code: 'ECHECKPOINTCORRUPT' });
    const recoveredPart: CheckpointPart = { partIndex: confirmed.partIndex, msgId: confirmed.msgId, plainSize: meta.plainSize, encSize: meta.encSize, ...(state.ref ? { chat: state.ref } : {}) };
    await store.commitPublication(reqPath, recoveredPart);
    state.committedParts!.set(confirmed.partIndex, { msgId: confirmed.msgId, size: meta.plainSize, encSize: meta.encSize, ...(state.ref ? { chat: state.ref, dono: true } : {}) });
    state.publicationStates.set(confirmed.partIndex, { ...confirmed, status: 'committed' });
    state.publicationState = { ...confirmed, status: 'committed' };
    state.pendingPublications?.delete(confirmed.partIndex);
    if (state.pendingPublication?.partIndex === confirmed.partIndex) delete state.pendingPublication;
    if (state.pendingPublication?.partIndex === confirmed.partIndex) delete state.pendingPublication;
  }
  syncUploadedParts(state);
}

function sumCommittedEncBytes(state: PutState): number {
  let total = 0;
  for (const partIndex of state.committedParts?.keys() ?? []) total += state.partsMeta[partIndex]?.encSize ?? 0;
  return total;
}

function aggregateUploadProgress(state: PutState): number {
  let total = sumCommittedEncBytes(state);
  for (const [partIndex, bytes] of state.partProgressBytes ?? []) {
    if (state.committedParts?.has(partIndex)) continue;
    total += Math.min(state.partsMeta[partIndex]?.encSize ?? 0, Math.max(0, bytes));
  }
  // SaveFilePart byte progress is not a durable publication. Keep the visible
  // percentage below 100 until every logical part has a committed SendMedia
  // and checkpoint record, so the final in-flight RPC cannot look complete.
  const hasUncommittedParts = state.partsMeta.some((part) =>
    part.encSize > 0 && !state.committedParts?.has(part.partIndex),
  );
  const ceiling = hasUncommittedParts ? Math.floor(state.totalEnc * 0.99) : state.totalEnc;
  return Math.min(ceiling, state.totalEnc, total);
}

function syncUploadedParts(state: PutState): void {
  const committed = state.committedParts ?? new Map<number, IndexPart>();
  state.committedParts = committed;
  state.uploadedParts = [...committed.entries()].sort(([left], [right]) => left - right).map(([, part]) => part);
}

function toCheckpointParts(state: PutState): CheckpointPart[] {
  const committed = state.committedParts ?? new Map<number, IndexPart>();
  return [...committed.entries()].sort(([left], [right]) => left - right).map(([partIndex, part]) => {
    const meta = state.partsMeta[partIndex];
    const entry: CheckpointPart = {
      partIndex,
      msgId: part.msgId,
      plainSize: part.size ?? meta?.plainSize ?? 0,
      encSize: part.encSize ?? meta?.encSize ?? 0,
    };
    if (part.chat) entry.chat = part.chat;
    return entry;
  });
}

function buildCheckpointPayload(reqPath: string, state: PutState): UploadCheckpoint {
  const publications = [...(state.publicationStates?.values() ?? [])].sort((left, right) => left.partIndex - right.partIndex);
  return {
    v: 2,
    publicationVersion: 1,
    reqPath,
    totalPlain: state.totalPlain,
    partSizeMib: state.partSizeMib,
    contentSha256: state.contentSha256,
    fileId: state.fileId,
    wrappedKey: state.wrappedKey!,
    ref: state.ref,
    parts: toCheckpointParts(state),
    publications,
    ...(state.pendingPublication ? { pendingPublication: { ...state.pendingPublication } } : {}),
    ...(state.publicationState ? { publicationState: { ...state.publicationState } } : {}),
  };
}

type PartRetryOutcome = 'retry' | 'cancelled' | 'timeout';

interface PartRetryGate {
  pending: Map<number, { partIndex: number; settle: (outcome: PartRetryOutcome) => void }>;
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
      const pending = gate.pending.get(partIndex);
      if (!pending) return false;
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
    // Rehydrate every unresolved SendMedia lease before this PUT can enqueue
    // a new logical part, preventing post-restart reuse of an ambiguous owner.
    await restoreUnresolvedSchedulerLeases(ctx, store);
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
    const partRetryGate: PartRetryGate = { pending: new Map() };
    registerUploadControl(ctx, tracker, slot, isCancelled, partRetryGate);
    const waitIfPaused = (cancelled: IsCancelledFn = isCancelled): Promise<void> => slot.waitIfPaused(cancelled);
    // Boreal window: stay 'queued' through prep (channelFor/checkpoint resume);
    // clear only at the send edge so telemetry never counts prep as active.
    // P4: send edge tambem limpa qualquer phase residual — a partir daqui e
    // envio real, nunca preparacao (inclusive retomada apos prep longo).
    delete tracker.phase;
    tracker.queued = false;
    state.progressStage?.('uploading');
    ctx.onActivity();
    await sendPartsSequentially(ctx, reqPath, state, store, tracker, isCancelled, waitIfPaused, partRetryGate);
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
    rebaseTrackerToSent(tracker, sumCommittedEncBytes(state));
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
    const resumed = state.committedParts?.get(pt.partIndex) ?? state.uploadedParts[idx];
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

function canParkPartRetry(ctx: DriveContext, state: PutState, isCancelled: IsCancelledFn): boolean {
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
      if (gate.pending.get(partIndex)?.settle === settle) gate.pending.delete(partIndex);
      resolve(outcome);
    };
    const parkMs = ctx.partRetryParkMs && ctx.partRetryParkMs > 0 ? ctx.partRetryParkMs : PART_RETRY_PARK_MS_DEFAULT;
    // Sem unref: este timer é o caminho de resolução do promise awaitado
    // (timeout). Com unref, o processo pode encerrar com o park pendente
    // e o runner cancela os testes seguintes (cancelledByParent).
    timer = setTimeout(() => settle('timeout'), parkMs);
    if (gate.pending.has(partIndex)) { settle('cancelled'); return; }
    gate.pending.set(partIndex, { partIndex, settle });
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
): Promise<{ msgId: number; size: number }> {
  const partName = `${state.fileId}.p${pt.partIndex}.bin`;
  for (;;) {
    state.progressStage?.('uploading');
    if (partEntry) {
      partEntry.status = 'uploading';
      partEntry.doneBytes = 0;
      delete partEntry.error;
      ctx.onActivity();
    }
    try {
      const pending = state.pendingPublications?.get(pt.partIndex)
        ?? (state.pendingPublication?.partIndex === pt.partIndex ? state.pendingPublication : undefined);
      const preferredOwnerId = pending?.ownerId;
      const preferredReservationId = pending?.reservationId;
      const randomId = deriveSendMediaRandomId(state.fileId, pt.partIndex);
      const onOwnerSelected = async (ownerId: string, reservationId?: string): Promise<void> => {
        const owner: PendingPublicationOwner = { partIndex: pt.partIndex, ownerId, ...(reservationId ? { reservationId } : {}) };
        state.pendingPublications ??= new Map();
        state.publicationStates ??= new Map();
        state.pendingPublications.set(pt.partIndex, owner);
        state.pendingPublication = owner;
        const previous = state.publicationStates.get(pt.partIndex);
        if (previous && previous.randomId && previous.randomId !== randomId) {
          throw Object.assign(new Error('Identidade randomId divergente para a parte.'), { code: 'ECHECKPOINTTRANSITION' });
        }
        if (previous && previous.ownerId !== ownerId && previous.status !== 'rejected') {
          throw Object.assign(new Error('Owner divergente sem rejei??o RPC definitiva.'), { code: 'ECHECKPOINTTRANSITION' });
        }
        const publication: PublicationJournalState = previous?.status === 'rejected'
          ? { status: 'prepared', partIndex: pt.partIndex, randomId, ownerId, ...(reservationId ? { reservationId } : {}) }
          : previous
            ? { ...previous, ownerId, ...(reservationId ? { reservationId } : {}) }
            : { status: 'prepared', partIndex: pt.partIndex, randomId, ownerId, ...(reservationId ? { reservationId } : {}) };
        state.publicationStates.set(pt.partIndex, publication);
        state.publicationState = publication;
        await store.updatePublication(reqPath, publication);
      };
      const onPublicationState = async (status: 'sending' | 'unknown' | 'rejected' | 'confirmed', msgId?: number): Promise<void> => {
        const previous = state.publicationStates?.get(pt.partIndex);
        if (!previous || previous.randomId !== randomId) {
          throw Object.assign(new Error('Journal de publica??o ausente antes do RPC SendMedia.'), { code: 'ECHECKPOINT' });
        }
        const publication: PublicationJournalState = {
          ...previous,
          status,
          ...(msgId !== undefined ? { msgId } : {}),
        };
        if (status !== 'confirmed') delete publication.msgId;
        await store.updatePublication(reqPath, publication);
        state.publicationStates!.set(pt.partIndex, publication);
        state.publicationState = publication;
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
          state.partProgressBytes ??= new Map();
          state.partProgressBytes.set(pt.partIndex, Math.round(frac * pt.encSize));
          tracker.set(aggregateUploadProgress(state));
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
        state.fileId,
        preferredReservationId,
        pt.partIndex,
      );
    } catch (err) {
      const errMsg = (err as ErrorLike).message || String(err);
      ctx.log(`Falha no envio da parte ${pt.partIndex} (${pt.encSize} B cifrados): ${errMsg}`);
      if (partEntry) {
        partEntry.status = 'error';
        partEntry.error = errMsg;
        ctx.onActivity();
      }
      if (!canParkPartRetry(ctx, state, isCancelled)) {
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
  waitIfPaused: (cancelled?: IsCancelledFn) => Promise<void>,
  gate: PartRetryGate,
): Promise<void> {
  syncUploadedParts(state);
  tracker.set(sumCommittedEncBytes(state));
  tracker.partsState = tracker.partsState || initPartsState(state);
  const partsState = tracker.partsState;
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;
  const dispatchAbort = new AbortController();
  const dispatchCancelled = (() => isCancelled() || dispatchAbort.signal.aborted) as IsCancelledFn;
  dispatchCancelled.onCancel = (listener) => {
    const disposeOriginal = isCancelled.onCancel?.(listener);
    const onAbort = (): void => listener();
    dispatchAbort.signal.addEventListener('abort', onAbort, { once: true });
    return () => {
      disposeOriginal?.();
      dispatchAbort.signal.removeEventListener('abort', onAbort);
    };
  };
  const pendingCount = state.partsMeta.filter((part) => !state.committedParts?.has(part.partIndex) && part.plainSize > 0 && part.encSize > 0).length;
  const configured = Number(typeof ctx.getLogicalPartConcurrency === 'function' ? ctx.getLogicalPartConcurrency() : 1);
  const concurrency = Math.max(1, Math.min(16, Number.isFinite(configured) ? Math.trunc(configured) : 1));
  const workerCount = Math.min(concurrency, Math.max(1, pendingCount));

  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= state.partsMeta.length) return;
      const part = state.partsMeta[index];
      if (state.committedParts?.has(part.partIndex) || part.plainSize === 0 || part.encSize === 0) continue;
      try {
        state.progressStage?.('paused');
        await waitIfPaused(dispatchCancelled);
        if (failed) return;
        state.progressStage?.('uploading');
        if (dispatchCancelled()) throw abortError();
        if (ctx.getVaultEpoch() !== state.startEpoch || !ctx.getMasterKey()) throw lockedError();
        const partEntry = partsState[part.partIndex];
        const result = await sendOnePartWithRetryPark(
          ctx, reqPath, store, state, part, partEntry, tracker,
          sumCommittedEncBytes(state), dispatchCancelled, () => waitIfPaused(dispatchCancelled), gate,
        );
        const publication = state.publicationStates?.get(part.partIndex);
        if (publication?.status !== 'confirmed' || publication.msgId !== result.msgId) {
          const randomId = deriveSendMediaRandomId(state.fileId, part.partIndex);
          const prepared: PublicationJournalState = publication
            ? publication
            : {
              status: 'prepared', partIndex: part.partIndex, randomId,
              ownerId: state.pendingPublications?.get(part.partIndex)?.ownerId ?? 'primary',
            };
          if (!publication) await store.updatePublication(reqPath, prepared);
          const confirmed: PublicationJournalState = { ...prepared, status: 'confirmed', msgId: result.msgId };
          await store.updatePublication(reqPath, confirmed);
          state.publicationStates ??= new Map();
          state.publicationStates.set(part.partIndex, confirmed);
        }
        const entry: IndexPart = { msgId: result.msgId, size: part.plainSize, encSize: part.encSize };
        if (state.ref) Object.assign(entry, { chat: state.ref, dono: true });
        await store.commitPublication(reqPath, {
          partIndex: part.partIndex,
          msgId: result.msgId,
          plainSize: part.plainSize,
          encSize: part.encSize,
          ...(state.ref ? { chat: state.ref } : {}),
        });
        state.committedParts ??= new Map();
        state.committedParts.set(part.partIndex, entry);
        state.publicationStates!.set(part.partIndex, { ...state.publicationStates!.get(part.partIndex)!, status: 'committed' });
        state.pendingPublications?.delete(part.partIndex);
        if (state.pendingPublication?.partIndex === part.partIndex) delete state.pendingPublication;
        if (state.publicationState?.partIndex === part.partIndex) state.publicationState = { ...state.publicationState, status: 'committed' };
        state.partProgressBytes?.delete(part.partIndex);
        syncUploadedParts(state);
        if (partEntry) {
          partEntry.status = 'done';
          partEntry.doneBytes = part.plainSize;
          partEntry.msgId = result.msgId;
        }
        tracker.set(aggregateUploadProgress(state));
        ctx.onActivity();
        ctx.log(`Parte ${part.partIndex} enviada: msgId=${result.msgId} plain=${part.plainSize} B enc=${part.encSize} B`);
        state.progressAck?.(part.partIndex, state.partsMeta.length);
      } catch (error) {
        if (!failed) {
          firstError = error;
          failed = true;
          dispatchAbort.abort();
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw firstError;
  syncUploadedParts(state);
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
