// PUT phase 1: validate target, stream the body and encrypt it into temp .part files.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import { PLAIN_BLOCK_SIZE } from '../crypto';
import { parentOf } from '../index-store';
import type { IndexNode } from '../index-store';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DriveContext, IsCancelledFn, PutPartMeta, PutState } from './types';

// Default chunk size for NEW uploads comes from webdav/constants (single source).
// Legacy files already on Telegram were split at PART_PLAIN_MAX (1800 blocks ~ 1.8 GB).
// Changing PART_PLAIN_MAX would break reads of existing files — keep it as-is.
// New uploads use this smaller cap so a failed upload only requires re-sending 20 MiB.
import { CHUNK_SIZE_KIB_DEFAULT } from './constants';
import { clampLogicalPartMib } from '../tuning';

/** Logical part size in bytes: configurable, defaulting to 20 MiB. */
function partTargetBytes(ctx: DriveContext): number {
  const requestedMib = Number(typeof ctx.getPartSizeMib === 'function' ? ctx.getPartSizeMib() : 0);
  const safeMib = Number.isFinite(requestedMib) && requestedMib !== 0
    ? Math.max(1, Math.round(requestedMib))
    : 20;
  // Guard: a part below one block would never rotate. The shared 1999 MiB
  // ceiling leaves room for AES-GCM overhead under 4000 x 512 KiB MTProto parts.
  return clampLogicalPartMib(safeMib) * 1024 * 1024;
}

function endStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}

function writeBlocksToStream(stream: fs.WriteStream, blocks: Buffer[]): boolean {
  let needDrain = false;
  for (let i = 0; i < blocks.length; i++) {
    if (!stream.write(blocks[i])) needDrain = true;
  }
  return needDrain;
}

export function validatePutTarget(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): { ok: true; existing: IndexNode | null } | { ok: false } {
  if (reqPath === '/') { req.resume(); res.writeHead(405); res.end(); return { ok: false }; }
  const parent = ctx.index.get(parentOf(reqPath));
  if (!parent || parent.type !== 'dir') { req.resume(); res.writeHead(409); res.end('Pasta pai não existe'); return { ok: false }; }
  const existing = ctx.index.get(reqPath);
  if (existing && existing.type === 'dir') { req.resume(); res.writeHead(405); res.end(); return { ok: false }; }
  if (!ctx.getMasterKey()) {
    req.resume();
    res.writeHead(423, { Connection: 'close', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Cofre bloqueado');
    return { ok: false };
  }
  if (typeof ctx.storage?.uploadFile !== 'function') {
    req.resume();
    res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Telegram ainda conectando');
    return { ok: false };
  }
  return { ok: true, existing };
}

function openPutPart(ctx: DriveContext, state: PutState): void {
  const partIndex = state.nextPartIndex++;
  const filePath = path.join(ctx.tmpDir, `${state.tmpId}.${partIndex}.part`);
  const stream = fs.createWriteStream(filePath, { flags: 'wx' });
  const enc = new cryptoMod.ChunkEncryptor({ fileKey: state.fileKey, fileId: state.fileId, partIndex });
  ctx._tmpInUse.add(filePath);
  state.cur = { filePath, stream, enc, partIndex, plainSize: 0, encSize: 0 };
  state.partsMeta.push(state.cur);
}

function finalizePutPart(partObj: PutPartMeta | null, state: PutState): void {
  if (!partObj) return;
  writeBlocksToStream(partObj.stream, partObj.enc.flush());
  partObj.plainSize = partObj.enc.plainSize;
  partObj.encSize = partObj.enc.encSize;
  state.totalEnc += partObj.encSize;
  state.ends.push(endStream(partObj.stream));
  // Ack na espera (dev.29), fase 1 longa: parte lógica cifrada e fechada em
  // disco = progresso do servidor — renova o idle do bridge durante a cifra
  // de arquivos de vários GB. Frame distinto p/ não confundir com envio.
  state.progressAck?.(-1001 - partObj.partIndex, state.partsMeta.length);
}

function handlePartBoundaryOrDrain(ctx: DriveContext, req: IncomingMessage, state: PutState, needDrain: boolean): void {
  const cur = state.cur;
  if (!cur) return;
  // ponytail: pause once on saturation; the single drain listener resumes.
  // Reaching the part boundary while paused must not drop the resume: the
  // finished part's stream is ending and will never emit 'drain', so waiting
  // on it would strand the request paused forever (the resume-on-boundary
  // branch below covers the boundary; a mid-part saturation still drains).
  if (needDrain) {
    if (cur.plainSize >= partTargetBytes(ctx)) {
      const donePart = cur;
      state.cur = null;
      finalizePutPart(donePart, state);
      if (!state.recvAt.manualPaused) req.resume();
      return;
    }
    req.pause();
    state.progressLocalWork?.(true);
    cur.stream.once('drain', () => {
      state.progressLocalWork?.(false);
      if (!state.recvAt.manualPaused) req.resume();
    });
    return;
  }
  if (cur.plainSize >= partTargetBytes(ctx)) {
    const donePart = cur;
    state.cur = null;
    finalizePutPart(donePart, state);
  }
}

function processIncomingChunk(ctx: DriveContext, req: IncomingMessage, state: PutState, chunk: Buffer, onStreamError: (err: unknown) => void): void {
  let off = 0;
  while (off < chunk.length) {
    if (!state.cur) {
      openPutPart(ctx, state);
      state.cur!.stream.on('error', onStreamError);
    }
    const cur = state.cur!;
    const take = Math.min(chunk.length - off, partTargetBytes(ctx) - cur.plainSize);
    const blocks = cur.enc.push(chunk.subarray(off, off + take));
    const needDrain = writeBlocksToStream(cur.stream, blocks);
    cur.plainSize += take;
    state.totalPlain += take;
    off += take;
    state.recvAt.set(state.totalPlain);
    handlePartBoundaryOrDrain(ctx, req, state, needDrain);
  }
}

function receivePutBody(ctx: DriveContext, req: IncomingMessage, state: PutState, isCancelled?: IsCancelledFn): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const hash = crypto.createHash('sha256');
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      if (offCancel) offCancel();
      reject(err);
    };
    const abortErr = (): Error => Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    // UI cancel (isCancelled.cancel) destroys req/res; Node 24 emits 'close'
    // with complete===undefined and 'aborted' may never fire, leaving this
    // await parked forever (license + tracker held). The onCancel listener
    // is the deterministic settle path; req events remain as socket backup.
    let offCancel: (() => void) | null = null;
    if (isCancelled && typeof isCancelled.onCancel === 'function') {
      offCancel = isCancelled.onCancel(() => fail(abortErr()));
    }
    req.on('error', fail);
    req.on('aborted', () => fail(abortErr()));
    // Truncated abort (C1): 'close' before 'end' with incomplete body must
    // fail the receive. Guard on req.complete===false only; normal completion
    // sets complete=true and 'end' settles first. Socket close is the signal.
    req.on('close', () => { if (!req.complete) fail(abortErr()); });
    req.socket?.once?.('close', () => { if (!req.complete) fail(abortErr()); });
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        hash.update(chunk);
        processIncomingChunk(ctx, req, state, chunk, fail);
      } catch (err) {
        fail(err);
      }
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const lastPart = state.cur;
        state.cur = null;
        finalizePutPart(lastPart, state);
        state.contentSha256 = hash.digest('hex');
        state.progressLocalWork?.(true);
        Promise.all(state.ends).then(() => {
          if (settled) return;
          settled = true;
          if (offCancel) offCancel();
          resolve();
        }, fail);
      } catch (err) { fail(err); }
    });
  });
}

export async function receiveAndEncryptPut(ctx: DriveContext, req: IncomingMessage, state: PutState, isCancelled?: IsCancelledFn): Promise<void> {
  state.partSizeMib = Math.round(partTargetBytes(ctx) / (1024 * 1024));
  ctx.log(`[put] inicio PUT path=${req.url || ''} contentLength=${Number(req.headers?.['content-length']) || 0} uploadId=${state.uploadTracker?.id || state.recvAt?.id || ''}`);
  try {
    await receivePutBody(ctx, req, state, isCancelled);
    ctx.log(`Recebido+cifrado ${req.url || ''}: plain=${state.totalPlain} B enc=${state.totalEnc} B partes=${state.partsMeta.length}`);
    ctx.log(`[put] recebimento concluido path=${req.url || ''} plain=${state.totalPlain} enc=${state.totalEnc} partes=${state.partsMeta.length}`);
  } catch (e) {
    // A failed part stream may still be flushing buffered blocks: destroy the
    // current part AND every part still listed in partsMeta (boundary parts
    // already finalized into state.ends keep their end promises). Without
    // this the errored stream's handle stays open until GC/process exit.
    if (state.cur) {
      const dangling = state.cur;
      state.cur = null;
      try { dangling.stream.destroy(); } catch {}
    }
    for (const pt of state.partsMeta) {
      const s = pt.stream as { destroyed?: boolean; destroy?: () => void } | null;
      if (s && !s.destroyed && typeof s.destroy === 'function') {
        try { s.destroy(); } catch {}
      }
    }
    await Promise.allSettled(state.ends);
    throw e;
  } finally {
    // Tracker unico reutilizado como uploadTracker: quem desrastreia e a fase
    // de upload; falha/cancel aqui e coberto pelo finally de handlePut.
    if (!state.uploadTracker || state.uploadTracker !== state.recvAt) ctx._untrack(state.recvAt);
  }
}

export function cleanupPutParts(ctx: DriveContext, partsMeta: PutPartMeta[]): void {
  for (const pt of partsMeta) {
    ctx._tmpInUse.delete(pt.filePath);
    fs.rm(pt.filePath, { force: true }, (err) => {
      if (err) ctx.log('Não consegui remover temporário do PUT:', pt.filePath, err.message);
    });
  }
}