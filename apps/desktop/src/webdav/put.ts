// PUT orchestrator: encrypt to temp, upload parts, commit index, roll back or preserve checkpoint on failure.
import crypto = require('node:crypto');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import { baseOf, partTag } from '../index-store';
import type { ChatRef, IndexPart } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import { validatePutTarget, receiveAndEncryptPut, cleanupPutParts } from './put-receive';
import { uploadEncryptedParts, acquireUploadSlot, rollbackUploadedParts, createCheckpointStore } from './put-upload';
import { checkpointPartsToIndexParts } from './upload-checkpoint';
import { ProgressHeartbeat, resolveProgressHeartbeatMs } from './progress-heartbeat';
import { deleteOrphanParts } from './orphans';
import { OrphanDeleteJournal } from './orphan-journal';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DriveContext, ErrorLike, IsCancelledFn, PutState, UploadSlot } from './types';

function isCancellationFailure(err: unknown, isCancelled: IsCancelledFn): boolean {
  if (isCancelled()) return true;
  return (err as ErrorLike)?.code === 'ECONNABORTED';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function orphanJournalFor(ctx: DriveContext): OrphanDeleteJournal {
  return new OrphanDeleteJournal(ctx.checkpointDir || path.join(ctx.tmpDir, 'checkpoints'), ctx.log);
}

async function journalOrphanPartsBestEffort(ctx: DriveContext, parts: readonly IndexPart[], origin: string): Promise<boolean> {
  if (!parts.length) return true;
  try {
    await orphanJournalFor(ctx).record(parts);
    return true;
  } catch (err) {
    ctx.log(`Não consegui jornalizar partes órfãs (${origin}):`, errorMessage(err));
    return false;
  }
}

async function discardJournaledPartsBestEffort(ctx: DriveContext, parts: readonly IndexPart[], failedParts: readonly IndexPart[]): Promise<void> {
  if (!parts.length) return;
  try {
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    const succeededParts = parts.filter((part) => !failedTags.has(partTag(part)));
    await orphanJournalFor(ctx).discard(succeededParts);
  } catch (err) {
    ctx.log('Não consegui atualizar o journal de órfãos:', errorMessage(err));
  }
}

async function deleteAndDiscardJournaledOrphansBestEffort(ctx: DriveContext, parts: readonly IndexPart[], origin: string): Promise<void> {
  try {
    const failedParts = (await deleteOrphanParts(ctx.storage!, ctx.index, ctx.log, [...parts])) ?? [];
    await discardJournaledPartsBestEffort(ctx, parts, failedParts);
  } catch (err) {
    ctx.log(`Não consegui apagar partes órfãs (${origin}):`, errorMessage(err));
  }
}

interface QueuedOrphanParts {
  readonly journalDir: string;
  readonly parts: IndexPart[];
  readonly preserve?: boolean;
}

// Post-commit parts whose journal write failed (e.g. ENOSPC) stay queued in memory
// and are journaled and deleted on the next PUT cycle or after temp cleanup frees disk.
const queuedOrphanParts: QueuedOrphanParts[] = [];

async function flushQueuedOrphanEntry(ctx: DriveContext, entry: QueuedOrphanParts): Promise<void> {
  const journal = new OrphanDeleteJournal(entry.journalDir, ctx.log);
  try {
    await journal.record(entry.parts);
  } catch (err) {
    ctx.log('Não consegui jornalizar partes pendentes do commit:', errorMessage(err));
    queuedOrphanParts.push(entry);
    return;
  }
  if (entry.preserve) return;
  try {
    const failedParts = (await deleteOrphanParts(ctx.storage!, ctx.index, ctx.log, [...entry.parts])) ?? [];
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    await journal.discard(entry.parts.filter((part) => !failedTags.has(partTag(part))));
  } catch (err) {
    ctx.log('Não consegui apagar partes pendentes do commit:', errorMessage(err));
  }
}

async function flushQueuedOrphanParts(ctx: DriveContext): Promise<void> {
  if (!queuedOrphanParts.length) return;
  const pendingEntries = queuedOrphanParts.splice(0, queuedOrphanParts.length);
  for (const entry of pendingEntries) {
    await flushQueuedOrphanEntry(ctx, entry);
  }
}

async function handleCommittedOldParts(ctx: DriveContext, oldParts: IndexPart[]): Promise<void> {
  if (ctx.preserveReplacedParts) {
    const preserved = await journalOrphanPartsBestEffort(ctx, oldParts, 'commit-preserved');
    if (!preserved) {
      queuedOrphanParts.push({ journalDir: orphanJournalFor(ctx).journalDir, parts: [...oldParts], preserve: true });
    }
    return;
  }
  const journaled = await journalOrphanPartsBestEffort(ctx, oldParts, 'commit');
  if (!journaled) {
    queuedOrphanParts.push({ journalDir: orphanJournalFor(ctx).journalDir, parts: [...oldParts] });
    return;
  }
  await deleteAndDiscardJournaledOrphansBestEffort(ctx, oldParts, 'commit');
}

// Best-effort intent-to-delete for the parts this PUT is about to replace.
// Runs before the CAS point (see handlePut); failure only loses the crash
// witness, never blocks the commit — the post-commit handler re-journals.
async function preJournalReplacedParts(ctx: DriveContext, reqPath: string): Promise<IndexPart[]> {
  const existing = ctx.index.get(reqPath);
  const parts = existing && existing.type === 'file' ? (existing.parts || []) : [];
  if (!parts.length) return [];
  const journaled = await journalOrphanPartsBestEffort(ctx, parts, 'pre-commit');
  if (!journaled) {
    // Replacing the index without a durable witness can orphan the old remote
    // parts permanently if the process crashes before post-commit cleanup.
    // Keep the old index and the new upload checkpoint intact; retry after the
    // journal storage is writable again.
    throw Object.assign(new Error('Não foi possível persistir a intenção de limpeza das partes substituídas.'), {
      code: 'EORPHANJOURNALUNAVAILABLE',
    });
  }
  return parts;
}

// The commit did not land (CAS 412): pre-journaled parts are still the live
// node's parts, so the intent-to-delete must be withdrawn without deleting.
async function unjournalReplacedParts(ctx: DriveContext, parts: readonly IndexPart[]): Promise<void> {
  if (!parts.length) return;
  try {
    await orphanJournalFor(ctx).discard(parts);
  } catch (err) {
    ctx.log('Não consegui retirar partes do journal após 412:', errorMessage(err));
  }
}

async function rollbackJournaledPartsBestEffort(ctx: DriveContext, parts: readonly IndexPart[], ref: ChatRef | null, origin: string, journaled: boolean): Promise<void> {
  if (!journaled) {
    ctx.log(`Partes retidas sem apagar (${origin}): journal de órfãos indisponível.`);
    return;
  }
  try {
    const failedParts = (await rollbackUploadedParts(ctx, [...parts], ref)) ?? [];
    await discardJournaledPartsBestEffort(ctx, parts, failedParts);
  } catch (err) {
    ctx.log(`Não consegui apagar partes enviadas (${origin}):`, errorMessage(err));
  }
}

async function removeCheckpointBestEffort(ctx: DriveContext, reqPath: string, origin: string): Promise<boolean> {
  try {
    await createCheckpointStore(ctx).remove(reqPath);
    return true;
  } catch (err) {
    ctx.log(`Não consegui remover checkpoint (${origin}):`, errorMessage(err));
    return false;
  }
}

interface ExpectedIndexVersion {
  readonly supplied: boolean;
  readonly value: string | null;
}

function expectedIndexVersion(req: IncomingMessage): ExpectedIndexVersion {
  const header = req.headers['x-televault-expected-index-version'];
  if (header === undefined) return { supplied: false, value: null };
  if (typeof header !== 'string' || header.length > 80) throw Object.assign(new Error('Precondição de versão inválida.'), { code: 'EINVAL' });
  if (header === 'absent') return { supplied: true, value: null };
  if (!/^tv1:[0-9a-f]{64}$/i.test(header)) throw Object.assign(new Error('Precondição de versão inválida.'), { code: 'EINVAL' });
  return { supplied: true, value: header.toLowerCase() };
}

function putVersionMatches(ctx: DriveContext, reqPath: string, expected: ExpectedIndexVersion): boolean {
  return !expected.supplied || indexNodeVersionToken(ctx.index.get(reqPath)) === expected.value;
}

async function handlePutFailure(
  ctx: DriveContext,
  reqPath: string,
  state: PutState,
  isCancelled: IsCancelledFn,
  err: unknown,
): Promise<void> {
  // A cancelled SendMedia may already have been accepted by Telegram. Keep
  // its pre-persisted randomId witness so a later retry is deduplicated.
  const mediaCommitAmbiguous = Boolean((err as { isMediaCommitAmbiguous?: boolean } | null)?.isMediaCommitAmbiguous);
  // Logs2 A3/A5: non-cancel failures and ambiguous media commits preserve the checkpoint.
  if (!isCancellationFailure(err, isCancelled) || mediaCommitAmbiguous) {
    ctx.log(`[put] falha-preservada path=${reqPath} uploadId=${state.recvAt.id} mediaCommitAmbiguous=${mediaCommitAmbiguous} erro=${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const store = createCheckpointStore(ctx);
  if (state.uploadedParts.length > 0) {
    const journaled = await journalOrphanPartsBestEffort(ctx, state.uploadedParts, 'cancel-rollback');
    if (!journaled) {
      ctx.log('Checkpoint retido após cancelamento: journal de órfãos indisponível (cancel-rollback).');
      return;
    }
    await store.remove(reqPath);
    await rollbackJournaledPartsBestEffort(ctx, state.uploadedParts, state.ref, 'cancel-rollback', journaled);
    return;
  }
  const stale = await store.load(reqPath);
  if (!stale || stale.parts.length === 0) {
    await store.remove(reqPath);
    return;
  }
  const staleParts = checkpointPartsToIndexParts(stale);
  const journaled = await journalOrphanPartsBestEffort(ctx, staleParts, 'cancel-stale-checkpoint');
  if (!journaled) {
    ctx.log('Checkpoint stale retido: journal de órfãos indisponível (cancel-stale-checkpoint).');
    return;
  }
  await store.remove(reqPath);
  await deleteAndDiscardJournaledOrphansBestEffort(ctx, staleParts, 'cancel-stale-checkpoint');
}

async function cleanupCasConflict(ctx: DriveContext, reqPath: string, state: PutState): Promise<void> {
  // Best-effort only: a cleanup failure must never suppress the 412 outcome.
  const journaled = await journalOrphanPartsBestEffort(ctx, state.uploadedParts, 'cas-412');
  if (!journaled) {
    ctx.log('Checkpoint retido após conflito de versão: journal de órfãos indisponível (cas-412).');
    return;
  }
  const checkpointRemoved = await removeCheckpointBestEffort(ctx, reqPath, 'cas-412');
  if (!checkpointRemoved) {
    ctx.log('Partes do conflito CAS retidas no journal para varredura: checkpoint não removido (cas-412).');
    return;
  }
  if (state.uploadedParts.length > 0) {
    await rollbackJournaledPartsBestEffort(ctx, state.uploadedParts, state.ref, 'cas-412', journaled);
  }
}

function sourceMtimeMs(req: IncomingMessage): number | undefined {
  const header = req.headers['x-televault-source-mtime-ms'];
  if (typeof header !== 'string') return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function handlePut(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  // Logs2 item 1: cliente que pede Expect: 100-continue quer ack de progresso.
  // O servidor responde 100 já (socket vivo) e volta a emitir ack por parte
  // lógica concluída (sendPartsSequentially) — o idle do bridge renova a cada
  // ack e não mata fila/envio legítimo. Clientes sem Expect: nada muda.
  const wantsContinue = String(req.headers.expect || '').toLowerCase().includes('100-continue');
  // Ressalva A/B + parser do Node: 100 interino só chega 1x ao cliente
  // (headers descartados). O ack por parte vai como comentário HTTP no
  // corpo de um 200-provisório aberto na entrada — cada frame renova o
  // idle do bridge. O status final (201/204/erro) substitui via res.end
  // só se nenhum header final saiu; na prática o 200-provisório É aberto
  // cedo e o commit final só fecha o stream (status 200 p/ o bridge, que
  // mapeia 2xx como sucesso — corpo de progresso não entra no resultado).
  let progressStreamOpen = false;
  const openProgressStream = (): void => {
    if (progressStreamOpen || res.headersSent || res.writableEnded || res.destroyed) return;
    try {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-TeleVault-Progress-Stream': '1' });
      progressStreamOpen = true;
    } catch { /* socket morto: o fluxo principal trata o erro real */ }
  };
  const writeProgressFrame = (frame: string): boolean => {
    if (!wantsContinue) return false;
    openProgressStream();
    if (!progressStreamOpen || res.writableEnded || res.destroyed) return false;
    try {
      res.write(frame);
      return true;
    } catch {
      return false;
    }
  };
  const emitProgressAck = (partIndex: number, totalParts: number): void => {
    if (!wantsContinue) return;
    // Índices negativos = fase 1 (parte cifrada): prefixo distinto no frame.
    // Codificação: fase1 i viaja como partIndex=-(i+1)-1000 p/ não colidir
    // com o -1 de entrada (ack = parte persistida usa >=0).
    const frame = partIndex <= -1001
      ? `: progress fase1 part:${-1001 - partIndex}/${totalParts}\n`
      : `: progress part:${partIndex}/${totalParts}\n`;
    if (writeProgressFrame(frame)) progressHeartbeat.markFrame();
  };
  // Atividade de envio é distinta do ACK de persistência: o Telegram pode
  // dividir uma parte lógica em centenas de subpartes MTProto. Cada callback
  // representa bytes efetivamente enviados, mantendo o bridge vivo sem fingir
  // que a parte lógica já foi confirmada ou gravada no checkpoint.
  const emitProgressActivity = (partIndex: number, totalParts: number, fraction: number): void => {
    if (!wantsContinue || !Number.isFinite(fraction)) return;
    const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
    if (writeProgressFrame(`: progress sending part:${partIndex}/${totalParts} pct:${pct}\n`)) {
      progressHeartbeat.markFrame();
    }
  };
  // Ack de espera (dev.29): PUT vivo mas estacionado (fila de envio/fase 1
  // longa) emite frame periódico p/ o bridge não matar trabalho em fila.
  // Decisão: renovar por frame de estado — objetivo é 'servidor vivo
  // trabalhando'; quem quantifica a espera é o log [pool].
  const emitQueuedAck = (detail: string): void => {
    if (!wantsContinue) return;
    if (writeProgressFrame(`: progress queued ${detail}\n`)) progressHeartbeat.markFrame();
  };
  // Heartbeat cobre toda a fase de envio (cripto, recepção, fila, preparo,
  // upload lento e retry-park): só emite frame quando NENHUM frame real
  // (ack/activity/queued) saiu na última janela, evitando duplicidade.
  const progressHeartbeat = new ProgressHeartbeat({
    intervalMs: resolveProgressHeartbeatMs(ctx.progressHeartbeatMs),
    emit: (detail) => writeProgressFrame(`: progress queued ${detail}\n`),
  });
  const setProgressStage = (detail: string): void => {
    if (!wantsContinue) return;
    progressHeartbeat.setDetail(detail);
  };
  const startProgressHeartbeat = (detail: string): void => {
    if (!wantsContinue) return;
    progressHeartbeat.start(detail);
  };
  const check = validatePutTarget(ctx, req, res, reqPath);
  if (!check.ok) return;

  let expectedVersion: ExpectedIndexVersion;
  try {
    expectedVersion = expectedIndexVersion(req);
  } catch {
    req.resume();
    ctx.log(`[put] falha-resposta method=PUT path=${reqPath} http=400 classe=outro erro=Precondição de versão inválida.`);
    res.writeHead(400);
    res.end('Precondição de versão inválida.');
    return;
  }
  if (!putVersionMatches(ctx, reqPath, expectedVersion)) {
    req.resume();
    res.writeHead(412);
    res.end('A versão remota mudou; gere uma nova prévia.');
    return;
  }

  const masterKey = ctx.getMasterKey()!;
  const startEpoch = ctx.getVaultEpoch();
  const fileId = crypto.randomUUID();
  const fileKey = cryptoMod.generateFileKey();
  const wrappedKey = cryptoMod.wrapFileKey(masterKey, fileKey, fileId);
  let inReceiving = false;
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
    committedParts: new Map(),
    pendingPublications: new Map(),
    publicationStates: new Map(),
    partProgressBytes: new Map(),
    ref: null,
    totalPlain: 0,
    totalEnc: 0,
    cur: null,
    nextPartIndex: 0,
    ends: [],
    recvAt: ctx._track('recebendo', baseOf(reqPath), Number(req.headers['content-length']) || 0, reqPath),
    uploadTracker: undefined,
    progressAck: emitProgressAck,
    progressActivity: emitProgressActivity,
    progressStage: setProgressStage,
    progressLocalWork: (active) => {
      if (inReceiving) progressHeartbeat.setAllowed(active);
    },
  };
  state.uploadTracker = state.recvAt;
  if (wantsContinue) emitProgressAck(-1, 0);

  let aborted = false;
  let indexCommitted = false;
  const abortListeners = new Set<() => void>();
  const triggerAbort = (destroySocket = false): void => {
    progressHeartbeat.stop();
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
  res.on('error', () => triggerAbort(false));
  req.on('aborted', () => triggerAbort(false));
  req.on('close', () => {
    if (req.aborted) triggerAbort(false);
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

  // Gates (P0 redesign): phase 1 (receive+encrypt) is bounded by the 2x
  // crypto license so encryption can run ahead of sends; phase 2 (upload)
  // is admitted against transfersSimultaneas via acquireSendSlot — at the
  // limit, encrypted PUTs park FIFO paused instead of holding a send slot.
  // ponytail: 'recebendo' tracker exists pre-license (created at admission);
  // encrypted-but-not-sending PUTs stay bounded because the producer (CfApi
  // lifecycle cap / IPC worker cap) limits how many PUTs start at all.
  let slot: UploadSlot | null = null;
  const releaseSlotOnce = (): void => {
    if (!slot) return;
    const held = slot;
    slot = null;
    ctx.uploads.release(held);
  };
  let releaseCrypto: (() => void) | null = null;
  const releaseCryptoOnce = (): void => {
    if (!releaseCrypto) return;
    const held = releaseCrypto;
    releaseCrypto = null;
    held();
  };
  startProgressHeartbeat('orphan-cleanup');
  try {
    setProgressStage('orphan-cleanup');
    await flushQueuedOrphanParts(ctx);
    // Crypto license first (2x transfers): visible as aguardando-cripto while
    // contended; cancellable so a queued cancel drops the waiter (no ghost).
    setProgressStage('waiting-crypto');
    const cryptoWait = state.recvAt as unknown as Record<string, unknown>;
    cryptoWait.type = 'enviando';
    cryptoWait.phase = 'aguardando-cripto';
    ctx.onActivity();
    try {
      releaseCrypto = typeof ctx.uploads?.acquireCrypto === 'function'
        ? await ctx.uploads.acquireCrypto(isCancelled)
        : () => {};
    } catch (e) {
      state.recvAt.error = errorMessage(e);
      ctx.onActivity();
      ctx._untrack?.(state.recvAt);
      throw e;
    }
    state.uploadTracker = state.recvAt;
    cryptoWait.phase = 'recebendo';
    setProgressStage('receiving');
    // Receiving só emite heartbeat durante trabalho local (backpressure/flush);
    // cliente ocioso que não manda bytes não pode renovar o idle do bridge.
    inReceiving = true;
    progressHeartbeat.setAllowed(false);
    ctx.onActivity();
    try {
      await receiveAndEncryptPut(ctx, req, state, isCancelled);
    } finally {
      inReceiving = false;
      progressHeartbeat.setAllowed(true);
    }
    releaseCryptoOnce();
    // Send admission (P0 redesign): encrypt ran ahead under the 2x crypto
    // license; now admission against transfersSimultaneas. Below the live
    // limit the slot is granted at once; at/above it this PUT parks FIFO as
    // a visible paused upload (queued/paused, no slot, no crypto license)
    // and wakes when a slot frees or the limit rises (setLimit->drain).
    const sendWait = state.uploadTracker!;
    sendWait.queued = true;
    sendWait.paused = true;
    ctx.onActivity();
    // Ack na espera (dev.29): estacionado emite frame imediato + heartbeat
    // periódico enquanto espera o slot; ao adquirir, frame de aquisição e segue.
    setProgressStage('waiting-slot');
    emitQueuedAck('waiting-slot');
    // ponytail: symmetric guard to acquireCrypto above — legacy ctx fakes
    // expose only acquire(); fall back to it (cancellable) instead of
    // crashing on undefined. Real UploadPool always has acquireSendSlot.
    slot = typeof ctx.uploads?.acquireSendSlot === 'function'
      ? await ctx.uploads.acquireSendSlot(isCancelled)
      : await acquireUploadSlot(ctx, isCancelled);
    emitQueuedAck('slot-acquired');
    setProgressStage('preparing');
    sendWait.queued = false;
    sendWait.paused = false;
    let transfer: Awaited<ReturnType<typeof uploadEncryptedParts>>;
    try {
      transfer = await uploadEncryptedParts(ctx, reqPath, state, isCancelled, slot);
    } finally {
      slot = null; // ownership transferred: uploadEncryptedParts released it in its finally (success or failure)
    }
    if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    if (ctx.getVaultEpoch() !== startEpoch || !ctx.getMasterKey()) {
      throw Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
    }
    // The initial check avoids needless uploads; this second check is the
    // compare-and-swap point. No await occurs between it and putFile, so another
    // main-process index mutation cannot interleave before the commit. This CAS
    // covers the current in-process IndexStore; Telegram has no server-side
    // conditional-index commit, so an external write not yet fetched locally
    // remains a documented residual race.
    // Crash window: journal the replaced parts BEFORE the commit. Recording
    // after putFile is too late — a crash between commit and record leaks the
    // old parts with no local witness. Intent-to-delete is safe pre-commit:
    // every sweep re-checks usedTags(), so parts of a commit that never lands
    // stay referenced and leave the journal undeleted.
    const preJournaledParts = await preJournalReplacedParts(ctx, reqPath);
    // CAS point: no await between this check and putFile.
    if (!putVersionMatches(ctx, reqPath, expectedVersion)) {
      await unjournalReplacedParts(ctx, preJournaledParts);
      await cleanupCasConflict(ctx, reqPath, state);
      const casErr = 'A versão remota mudou durante o envio; a cópia local foi mantida como conflito.';
      if (state.uploadTracker) {
        state.uploadTracker.error = casErr;
        ctx.onTransferError?.({
          id: state.uploadTracker.id,
          type: 'erro',
          direction: 'upload',
          name: baseOf(reqPath),
          path: reqPath,
          done: state.uploadTracker.done,
          total: state.uploadTracker.total,
          started: state.uploadTracker.started,
          finishedAt: Date.now(),
          ts: Date.now(),
          status: 'error',
          error: casErr,
        });
      }
      // Stream de progresso aberto: o 412 não pode mais sair como header —
      // o frame final carrega o conflito e o bridge cai no erro nomeado.
      progressHeartbeat.stop();
      if (progressStreamOpen) {
        ctx.log(`[put] falha-resposta method=PUT path=${reqPath} http=412 classe=cas erro=A versão remota mudou durante o envio`);
        res.end(': progress conflict\n');
      } else {
        res.writeHead(412);
        res.end('A versão remota mudou durante o envio; a cópia local foi mantida como conflito.');
      }
      releaseSlotOnce();
      return;
    }
    const oldParts = ctx.index.putFile(reqPath, {
      size: state.totalPlain,
      parts: state.uploadedParts,
      fileId: state.fileId,
      wrappedKey: state.wrappedKey!,
      mtime: sourceMtimeMs(req),
    });
    indexCommitted = true;
    await removeCheckpointBestEffort(ctx, reqPath, 'post-commit');
    await handleCommittedOldParts(ctx, oldParts);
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
    ctx.log(`[put] PUT concluido path=${reqPath} uploadId=${transfer.id} plain=${state.totalPlain} enc=${state.totalEnc} partes=${state.uploadedParts.length}`);
    // Stream de progresso aberto (Expect): o 200-provisório já saiu — fecha
    // o corpo em vez de writeHead(201) (headers já enviados; cliente do
    // bridge trata 200-provisório como sucesso e descarta os frames).
    progressHeartbeat.stop();
    if (progressStreamOpen) {
      res.end();
    } else {
      res.writeHead(check.existing ? 204 : 201);
      res.end();
    }
  } catch (e) {
    const errMsg = errorMessage(e);
    ctx.log(`[put] falha PUT path=${reqPath} uploadId=${state.recvAt.id} erro=${errMsg}`);
    if (indexCommitted) {
      ctx.log(`PUT ${reqPath} ja foi commitado; preservando partes apesar da falha na resposta: ${errMsg}`);
    } else {
      if (state.uploadTracker && !state.uploadTracker.error) {
        state.uploadTracker.error = errMsg;
        if (ctx.active?.has?.(state.uploadTracker.id)) {
          ctx.onActivity();
        } else {
          ctx.onTransferError?.({
            id: state.uploadTracker.id,
            type: 'erro',
            direction: 'upload',
            name: baseOf(reqPath),
            path: reqPath,
            done: state.uploadTracker.done,
            total: state.uploadTracker.total,
            started: state.uploadTracker.started,
            finishedAt: Date.now(),
            ts: Date.now(),
            status: 'error',
            error: errMsg,
          });
        }
      }
      await handlePutFailure(ctx, reqPath, state, isCancelled, e);
    }
    // Stream de progresso aberto: _fail não consegue trocar o status —
    // fecha com frame de erro p/ o bridge não tratar como sucesso. Heartbeat
    // seguiu vivo durante o cleanup lento; para antes do end terminal.
    progressHeartbeat.stop();
    if (progressStreamOpen && !res.writableEnded && !res.destroyed) {
      res.end(`: progress error ${e instanceof Error ? e.message : String(e)}\n`);
    }
    throw e;
  } finally {
    progressHeartbeat.stop();
    releaseSlotOnce();
    releaseCryptoOnce();
    // Safety net for paths that never reach the upload phase (cancel/failure
    // during encryption or send-paused wait, where put-receive's finally
    // skips the reused tracker): releaseCrypto is idempotent; the tracker
    // untrack is a membership check so the upload phase's own _untrack
    // stays exactly 1x. ?. required (some harnesses omit _untrack).
    if (state.uploadTracker && ctx.active?.has?.(state.recvAt.id)) ctx._untrack?.(state.recvAt);
    fileKey.fill(0);
    state.fileKey.fill(0);
    cleanupPutParts(ctx, state.partsMeta);
    await flushQueuedOrphanParts(ctx);
    // Content is safely in the cloud, so the local copy may now be dehydrated
    // if it no longer fits cacheSizeGB. Only a committed upload asks for this;
    // a failed one leaves the file untouched.
    if (indexCommitted) {
      try {
        ctx.requestCacheReclaim?.('upload');
      } catch {
        // Never let space accounting fail a completed upload.
      }
    }
  }
}
