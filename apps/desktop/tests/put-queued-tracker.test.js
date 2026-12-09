'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadPool } = require('../src/webdav/upload-pool');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-queued-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCancelled() {
  let aborted = false;
  const listeners = new Set();
  const fn = () => aborted;
  fn.onCancel = (cb) => {
    if (aborted) { cb(); return () => {}; }
    listeners.add(cb);
    return () => listeners.delete(cb);
  };
  fn.cancel = () => {
    if (aborted) return;
    aborted = true;
    for (const cb of [...listeners]) cb();
    listeners.clear();
  };
  return fn;
}

function makeCtx(dir, storage) {
  const active = new Map();
  const controls = new Map();
  let uploadTracker = null;
  let seq = 0;
  const ctx = {
    active,
    controls,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    hooks: {},
    uploads: new UploadPool(1, () => {}),
    log() {},
    onActivity() {},
    getMasterKey: () => Buffer.alloc(32, 7),
    getVaultEpoch: () => 1,
    _tmpInUse: new Set(),
    _track(type, name, total, relPath = '') {
      seq++;
      const tracker = {
        id: `tx-${seq}`, type, name, path: relPath, total, done: 0,
        started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(),
        set(done) { if (done > this.done) this.done = done; },
      };
      active.set(tracker.id, tracker);
      if (type === 'enviando') uploadTracker = tracker;
      return tracker;
    },
    _untrack(tracker) {
      controls.delete(tracker.id);
      active.delete(tracker.id);
    },
    registerTransferControl(id, control) { controls.set(id, control); },
    uploadTracker: () => uploadTracker,
  };
  return ctx;
}

function makeState(dir) {
  const filePath = path.join(dir, 'part0.bin');
  fs.writeFileSync(filePath, Buffer.alloc(16, 1));
  return {
    fileId: 'file-1',
    fileKey: Buffer.alloc(32, 3),
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1,
    partSizeMib: 20,
    contentSha256: 'a'.repeat(64),
    tmpId: 't1',
    partsMeta: [{ filePath, stream: null, enc: null, partIndex: 0, plainSize: 16, encSize: 16 }],
    uploadedParts: [],
    ref: null,
    totalPlain: 16,
    totalEnc: 16,
    cur: null,
    nextPartIndex: 1,
    ends: [],
    recvAt: { id: 'recv-1', manualPaused: false },
  };
}

async function waitFor(predicate, label, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);
}

test('PUT na fila tem tracker visível e cancela antes do slot liberar', async (t) => {
  const dir = tempDir(t);
  const storage = {
    async uploadFile() { return { msgId: 9, size: 16 }; },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  const heldSlot = await ctx.uploads.acquire();
  const state = makeState(dir);
  const isCancelled = makeCancelled();
  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => ctx.uploadTracker(), 'tracker de upload criado antes do acquire');
  const tracker = ctx.uploadTracker();
  assert.equal(ctx.active.has(tracker.id), true, 'PUT enfileirado aparece na telemetria/lista');
  assert.equal(tracker.partsState[0].status, 'pending');
  assert.equal(tracker.queued, true, 'tracker sinaliza fila até o slot');
  const control = ctx.controls.get(tracker.id);
  assert.equal(typeof control.cancel, 'function', 'controle de fila expõe cancelamento');
  control.cancel();
  await assert.rejects(promise, /cancelado/, 'cancelamento rejeita sem esperar o slot');
  assert.equal(ctx.active.has(tracker.id), false, 'tracker sai da lista ao cancelar na fila');
  ctx.uploads.release(heldSlot);
  const reacquired = await withTimeout(ctx.uploads.acquire(), 2000, 'slot concedido após cancelamento na fila deve voltar ao pool');
  ctx.uploads.release(reacquired);
});

test('pause na fila é carregado para o slot e só envia após resume', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  let releaseUpload = null;
  const storage = {
    uploadFile() {
      attempts++;
      return new Promise((resolve) => { releaseUpload = () => resolve({ msgId: 9, size: 16 }); });
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  const heldSlot = await ctx.uploads.acquire();
  const state = makeState(dir);
  const isCancelled = makeCancelled();
  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => ctx.uploadTracker(), 'tracker de upload na fila');
  const tracker = ctx.uploadTracker();
  const queuedControl = ctx.controls.get(tracker.id);
  assert.equal(queuedControl.pause(), true);
  assert.equal(tracker.manualPaused, true);
  ctx.uploads.release(heldSlot);
  await waitFor(() => {
    const live = ctx.controls.get(tracker.id);
    return live && typeof live.retryPart === 'function';
  }, 'controle completo registrado após o slot');
  assert.equal(tracker.queued, false, 'slot obtido limpa a sinalização de fila');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(attempts, 0, 'pausado desde a fila não envia antes do resume');
  ctx.controls.get(tracker.id).resume();
  await waitFor(() => attempts === 1, 'envio após resume');
  releaseUpload();
  await promise;
  assert.equal(state.uploadedParts[0].msgId, 9);
});

test('PUT com slot livre conclui e desregistra o tracker', async (t) => {
  const dir = tempDir(t);
  const storage = {
    async uploadFile() { return { msgId: 9, size: 16 }; },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  const state = makeState(dir);
  const isCancelled = makeCancelled();
  await uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  assert.equal(state.uploadedParts[0].msgId, 9);
  assert.equal(ctx.active.size, 0, 'tracker removido ao concluir');
});
test('cancelamento na fila remove o waiter do pool na hora', async (t) => {
  const dir = tempDir(t);
  const storage = {
    async uploadFile() { return { msgId: 9, size: 16 }; },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  const heldSlot = await ctx.uploads.acquire();
  const state = makeState(dir);
  const isCancelled = makeCancelled();
  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => ctx.uploadTracker(), 'tracker de upload na fila');
  assert.equal(ctx.uploads.queue.length, 1, 'waiter enfileirado antes do cancelamento');
  ctx.controls.get(ctx.uploadTracker().id).cancel();
  await assert.rejects(promise, /cancelado/);
  assert.equal(ctx.uploads.queue.length, 0, 'waiter cancelado sai da fila na hora, sem esperar o slot');
  assert.equal(ctx.active.has(ctx.uploadTracker().id), false, 'tracker cancelado na fila não vaza');
  ctx.uploads.release(heldSlot);
  const reacquired = await withTimeout(ctx.uploads.acquire(), 2000, 'slot retorna ao pool após cancelamento na fila');
  ctx.uploads.release(reacquired);
});
