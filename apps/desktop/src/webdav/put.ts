// PUT orchestrator: encrypt to temp, upload parts, commit index, roll back or preserve checkpoint on failure.
import crypto = require('node:crypto');
import * as cryptoMod from '../crypto';
import { baseOf } from '../index-store';
import { validatePutTarget, receiveAndEncryptPut, cleanupPutParts } from './put-receive';
import { uploadEncryptedParts, rollbackUploadedParts, createCheckpointStore } from './put-upload';
import { checkpointPartsToIndexParts } from './upload-checkpoint';
import { deleteOrphanParts } from './orphans';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DriveContext, ErrorLike, IsCancelledFn, PutState } from './types';

function isCancellationFailure(err: unknown, isCancelled: IsCancelledFn): boolean {
  if (isCancelled()) return true;
  return (err as ErrorLike)?.code === 'ECONNABORTED';
}

async function handlePutFailure(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  isCancelled: IsCancelledFn,
  err: unknown,
): Promise<void> {
  if (!isCancellationFailure(err, isCancelled)) return;
  const store = createCheckpointStore(ctx);
  if (state.uploadedParts.length > 0) {
    await store.remove(reqPath);
    await rollbackUploadedParts(ctx, state.uploadedParts, state.ref);
    return;
  }
  const stale = await store.load(reqPath);
  await store.remove(reqPath);
  if (stale && stale.parts.length > 0 && ctx.storage && typeof ctx.storage.deleteMessages === 'function') {
    await deleteOrphanParts(ctx.storage, ctx.index, ctx.log, checkpointPartsToIndexParts(stale));
  }
}

export async function handlePut(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  const check = validatePutTarget(ctx, req, res, reqPath);
  if (!check.ok) return;

  const masterKey = ctx.getMasterKey()!;
  const startEpoch = ctx.getVaultEpoch();
  const fileId = crypto.randomUUID();
  const fileKey = cryptoMod.generateFileKey();
  const wrappedKey = cryptoMod.wrapFileKey(masterKey, fileKey, fileId);
  const state: PutState = {
    fileId,
    fileKey,
    wrappedKey,
    startEpoch,
    partSizeMib: 0,
    contentSha256: '',
    tmpId: crypto.randomBytes(6).toString('hex'),
    partsMeta: [],
    uploadedParts: [],
    ref: null,
    totalPlain: 0,
    totalEnc: 0,
    cur: null,
    nextPartIndex: 0,
    ends: [],
    recvAt: ctx._track('recebendo', baseOf(reqPath), Number(req.headers['content-length']) || 0, reqPath),
  };

  let aborted = false;
  let indexCommitted = false;
  const abortListeners = new Set<() => void>();
  const triggerAbort = (destroySocket = false): void => {
    if (!aborted) {
      aborted = true;
      for (const fn of abortListeners) fn();
      abortListeners.clear();
    }
    if (destroySocket) {
      if (!req.destroyed) req.destroy();
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  };
  res.on('close', () => {
    if (!res.writableEnded) triggerAbort(false);
  });
  const isCancelled = (() => aborted || req.aborted || res.destroyed) as IsCancelledFn;
  isCancelled.onCancel = (fn) => {
    if (isCancelled()) { fn(); return () => {}; }
    abortListeners.add(fn);
    return () => abortListeners.delete(fn);
  };
  isCancelled.cancel = () => triggerAbort(true);

  ctx.registerTransferControl(state.recvAt.id, {
    pause: () => {
      if (state.recvAt.manualPaused) return true;
      state.recvAt.paused = true;
      state.recvAt.manualPaused = true;
      state.recvAt.speedBps = 0;
      req.pause();
      ctx.onActivity();
      return true;
    },
    resume: () => {
      if (!state.recvAt.manualPaused) return true;
      state.recvAt.paused = false;
      state.recvAt.manualPaused = false;
      req.resume();
      ctx.onActivity();
      return true;
    },
    cancel: () => triggerAbort(true),
  });

  try {
    await receiveAndEncryptPut(ctx, req, state);
    const transfer = await uploadEncryptedParts(ctx, reqPath, state, isCancelled);
    if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    if (ctx.getVaultEpoch() !== startEpoch || !ctx.getMasterKey()) {
      throw Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
    }
    const oldParts = ctx.index.putFile(reqPath, {
      size: state.totalPlain,
      parts: state.uploadedParts,
      fileId: state.fileId,
      wrappedKey: state.wrappedKey!,
    });
    indexCommitted = true;
    await createCheckpointStore(ctx).remove(reqPath);
    await deleteOrphanParts(ctx.storage!, ctx.index, ctx.log, oldParts);
    ctx.onTransferComplete({
      id: transfer.id,
      type: 'concluído',
      direction: 'upload',
      name: baseOf(reqPath),
      path: reqPath,
      done: state.totalEnc,
      total: state.totalEnc,
      started: transfer.started,
      finishedAt: Date.now(),
      ts: Date.now(),
    });
    res.writeHead(check.existing ? 204 : 201);
    res.end();
  } catch (e) {
    if (indexCommitted) {
      ctx.log(`PUT ${reqPath} ja foi commitado; preservando partes apesar da falha na resposta: ${(e as ErrorLike)?.message || String(e)}`);
    } else {
      await handlePutFailure(ctx, reqPath, state, isCancelled, e);
    }
    throw e;
  } finally {
    fileKey.fill(0);
    state.fileKey.fill(0);
    cleanupPutParts(ctx, state.partsMeta);
  }
}
