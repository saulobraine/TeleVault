// PUT phase 2: upload encrypted parts to Telegram and roll back on failure.
import { baseOf } from '../index-store';
import type { IndexPart, ChatRef } from '../index-store';
import type { DriveContext, ErrorLike, IsCancelledFn, PutState, TransferTracker } from './types';

export async function uploadEncryptedParts(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  isCancelled: IsCancelledFn,
): Promise<{ id: string; started: number }> {
  const name = baseOf(reqPath);
  const slot = await ctx.uploads.acquire();
  try {
    if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    const tracker = ctx._track('enviando', name, state.totalEnc, reqPath);
    slot.tracker = tracker;
    if (state.recvAt.manualPaused) {
      slot.setManualPause(true);
    }
    if (slot.paused) {
      tracker.paused = true;
      tracker.manualPaused = slot.manualPaused;
      tracker.speedBps = 0;
      ctx.onActivity();
    }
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
    const waitIfPaused = (): Promise<void> => slot.waitIfPaused(isCancelled);
    try {
      state.ref = ctx.hooks.channelFor ? await ctx.hooks.channelFor(reqPath) : null;
      await sendPartsSequentially(ctx, state, tracker, isCancelled, waitIfPaused);
      return { id: tracker.id, started: tracker.started };
    } finally {
      slot.tracker = null;
      ctx._untrack(tracker);
    }
  } finally {
    ctx.uploads.release(slot);
  }
}

async function sendPartsSequentially(
  ctx: DriveContext,
  state: PutState,
  tracker: TransferTracker,
  isCancelled: IsCancelledFn,
  waitIfPaused: () => Promise<void>
): Promise<void> {
  let sent = 0;
  for (const pt of state.partsMeta) {
    if (waitIfPaused) await waitIfPaused();
    if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    if (pt.plainSize === 0 || pt.encSize === 0) continue;
    const partName = `${state.fileId}.p${pt.partIndex}.bin`;
    const res = await ctx.storage!.uploadFile(
      pt.filePath,
      partName,
      '',
      (frac) => tracker.set(sent + Math.round(frac * pt.encSize)),
      state.ref,
      isCancelled,
      waitIfPaused
    );
    sent += pt.encSize;
    const entry: IndexPart = { msgId: res.msgId, size: pt.plainSize, encSize: pt.encSize };
    if (state.ref) Object.assign(entry, { chat: state.ref, dono: true });
    state.uploadedParts.push(entry);
  }
}

export async function rollbackUploadedParts(ctx: DriveContext, uploadedParts: IndexPart[], ref: ChatRef | null): Promise<void> {
  if (!uploadedParts.length || typeof ctx.storage?.deleteMessages !== 'function') return;
  try {
    await ctx.storage.deleteMessages(uploadedParts.map((x) => x.msgId), ref);
  } catch (err) {
    ctx.log('Não consegui apagar partes enviadas', (err as ErrorLike).message);
  }
}