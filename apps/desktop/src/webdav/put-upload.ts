// PUT phase 2: upload encrypted parts to Telegram with persistent checkpoint resume and rollback.
import fs = require('node:fs');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import { baseOf } from '../index-store';
import type { IndexPart, ChatRef } from '../index-store';
import { deleteOrphanParts } from './orphans';
import {
  UploadCheckpointStore,
  checkpointPartsToIndexParts,
  type CheckpointPart,
  type UploadCheckpoint,
} from './upload-checkpoint';
import type { DriveContext, ErrorLike, IsCancelledFn, PartProgressState, PutPartMeta, PutState, TransferTracker, UploadSlot } from './types';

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
): Promise<void> {
  const tmpPath = `${filePath}.reenc`;
  const src = await fs.promises.open(filePath, 'r');
  const dst = await fs.promises.open(tmpPath, 'w', 0o600);
  try {
    await reencryptBlockLoop(src, dst, oldKey, oldFileId, newKey, newFileId, partIndex);
  } catch (err) {
    await src.close().catch(() => {});
    await dst.close().catch(() => {});
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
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
): Promise<void> {
  for (let i = startIndex; i < state.partsMeta.length; i++) {
    if (isCancelled()) throw abortError();
    const pt = state.partsMeta[i];
    if (pt.plainSize === 0 || pt.encSize === 0) continue;
    await reencryptPartFile(pt.filePath, state.fileKey, state.fileId, targetFileKey, targetFileId, pt.partIndex);
  }
}

async function dropStaleCheckpoint(ctx: DriveContext, store: UploadCheckpointStore, checkpoint: UploadCheckpoint): Promise<void> {
  if (checkpoint.parts.length > 0 && ctx.storage && typeof ctx.storage.deleteMessages === 'function') {
    await deleteOrphanParts(ctx.storage, ctx.index, ctx.log, checkpointPartsToIndexParts(checkpoint));
  }
  await store.remove(checkpoint.reqPath);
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
  const resumedKey = store.validateMatch(existing, {
    reqPath,
    totalPlain: state.totalPlain,
    partSizeMib: state.partSizeMib,
    contentSha256: state.contentSha256,
    partsMeta: state.partsMeta,
    masterKey,
  });
  if (!resumedKey) {
    await dropStaleCheckpoint(ctx, store, existing);
    return;
  }
  try {
    await reencryptPendingParts(state, existing.fileId, resumedKey, existing.parts.length, isCancelled);
  } catch (err) {
    resumedKey.fill(0);
    throw err;
  }
  state.fileKey.fill(0);
  state.fileId = existing.fileId;
  state.fileKey = resumedKey;
  state.wrappedKey = existing.wrappedKey;
  state.uploadedParts = checkpointPartsToIndexParts(existing);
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
    reqPath,
    totalPlain: state.totalPlain,
    partSizeMib: state.partSizeMib,
    contentSha256: state.contentSha256,
    fileId: state.fileId,
    wrappedKey: state.wrappedKey!,
    ref: state.ref,
    parts: toCheckpointParts(state.uploadedParts, state.partsMeta),
  };
}

function registerUploadControl(ctx: DriveContext, tracker: TransferTracker, slot: { setManualPause(p: boolean): boolean }, isCancelled: IsCancelledFn): void {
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
  });
}

async function runUploadWithSlot(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  slot: UploadSlot,
  isCancelled: IsCancelledFn,
): Promise<{ id: string; started: number }> {
  if (isCancelled()) throw abortError();
  const masterKey = ctx.getMasterKey();
  if (!masterKey || ctx.getVaultEpoch() !== state.startEpoch) throw lockedError();

  const store = createCheckpointStore(ctx);
  state.ref = ctx.hooks.channelFor ? await ctx.hooks.channelFor(reqPath) : null;
  await prepareResumeOrCleanStale(ctx, reqPath, state, store, masterKey, isCancelled);

  const tracker = ctx._track('enviando', baseOf(reqPath), state.totalEnc, reqPath);
  tracker.partsState = initPartsState(state);
  slot.tracker = tracker;
  if (state.recvAt.manualPaused) slot.setManualPause(true);
  if (slot.paused) {
    tracker.paused = true;
    tracker.manualPaused = slot.manualPaused;
    tracker.speedBps = 0;
    ctx.onActivity();
  }
  registerUploadControl(ctx, tracker, slot, isCancelled);
  const waitIfPaused = (): Promise<void> => slot.waitIfPaused(isCancelled);
  try {
    await sendPartsSequentially(ctx, reqPath, state, store, tracker, isCancelled, waitIfPaused);
    return { id: tracker.id, started: tracker.started };
  } catch (err) {
    tracker.error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    slot.tracker = null;
    ctx._untrack(tracker);
  }
}

export async function uploadEncryptedParts(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  isCancelled: IsCancelledFn,
): Promise<{ id: string; started: number }> {
  const slot = await ctx.uploads.acquire();
  try {
    return await runUploadWithSlot(ctx, reqPath, state, slot, isCancelled);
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

async function sendPartsSequentially(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  store: UploadCheckpointStore,
  tracker: TransferTracker,
  isCancelled: IsCancelledFn,
  waitIfPaused: () => Promise<void>,
): Promise<void> {
  const startIndex = state.uploadedParts.length;
  let sent = sumUploadedEncBytes(state.partsMeta, startIndex);
  if (sent > 0) {
    tracker.done = sent;
    tracker._sampleDone = sent;
  }
  const partsState = tracker.partsState || initPartsState(state);
  tracker.partsState = partsState;

  for (let i = startIndex; i < state.partsMeta.length; i++) {
    const pt = state.partsMeta[i];
    const partEntry = partsState[i];
    await waitIfPaused();
    if (isCancelled()) throw abortError();
    if (ctx.getVaultEpoch() !== state.startEpoch || !ctx.getMasterKey()) throw lockedError();
    if (pt.plainSize === 0 || pt.encSize === 0) continue;

    if (partEntry) {
      partEntry.status = 'uploading';
      partEntry.doneBytes = 0;
      ctx.onActivity();
    }

    const partName = `${state.fileId}.p${pt.partIndex}.bin`;
    let res: { msgId: number; size: number };
    try {
      res = await ctx.storage!.uploadFile(
        pt.filePath,
        partName,
        '',
        (frac, botName) => {
          if (botName) tracker.botName = botName;
          if (partEntry) {
            partEntry.doneBytes = Math.min(pt.plainSize, Math.round(frac * pt.plainSize));
          }
          tracker.set(sent + Math.round(frac * pt.encSize));
        },
        state.ref,
        isCancelled,
        waitIfPaused,
      );
    } catch (err) {
      if (partEntry) {
        partEntry.status = 'error';
        partEntry.error = (err as ErrorLike).message || String(err);
        ctx.onActivity();
      }
      throw err;
    }
    sent += pt.encSize;
    if (partEntry) {
      partEntry.status = 'done';
      partEntry.doneBytes = pt.plainSize;
      partEntry.msgId = res.msgId;
      ctx.onActivity();
    }
    const entry: IndexPart = { msgId: res.msgId, size: pt.plainSize, encSize: pt.encSize };
    if (state.ref) Object.assign(entry, { chat: state.ref, dono: true });
    state.uploadedParts.push(entry);
    await store.save(buildCheckpointPayload(reqPath, state));
  }
}

function groupPartsByChat(
  uploadedParts: IndexPart[],
  fallbackRef: ChatRef | null,
): Array<{ chat: ChatRef | null; ids: number[] }> {
  const groups = new Map<string, { chat: ChatRef | null; ids: number[] }>();
  for (const part of uploadedParts) {
    const targetChat = part.chat ?? fallbackRef ?? null;
    const key = targetChat ? JSON.stringify(targetChat) : '';
    const existing = groups.get(key) ?? { chat: targetChat, ids: [] };
    existing.ids.push(part.msgId);
    groups.set(key, existing);
  }
  return [...groups.values()];
}

export async function rollbackUploadedParts(ctx: DriveContext, uploadedParts: IndexPart[], ref: ChatRef | null): Promise<void> {
  if (!uploadedParts.length || typeof ctx.storage?.deleteMessages !== 'function') return;
  for (const group of groupPartsByChat(uploadedParts, ref)) {
    try {
      await ctx.storage.deleteMessages(group.ids, group.chat);
    } catch (err) {
      ctx.log('Não consegui apagar partes enviadas', (err as ErrorLike).message);
    }
  }
}
