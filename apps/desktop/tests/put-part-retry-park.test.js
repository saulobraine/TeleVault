'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadPool } = require('../src/webdav/upload-pool');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-park-'));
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

function makeCtx(dir, storage, { allowPartRetryPark = true, partRetryParkMs } = {}) {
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
    allowPartRetryPark,
    partRetryParkMs,
    uploads: new UploadPool(2, () => {}),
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

function makeState(dir, partsCount) {
  const partsMeta = [];
  for (let i = 0; i < partsCount; i++) {
    const filePath = path.join(dir, `part${i}.bin`);
    fs.writeFileSync(filePath, Buffer.alloc(16, i + 1));
    partsMeta.push({ filePath, stream: null, enc: null, partIndex: i, plainSize: 16, encSize: 16 });
  }
  return {
    fileId: 'file-1',
    fileKey: Buffer.alloc(32, 3),
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1,
    partSizeMib: 20,
    contentSha256: 'a'.repeat(64),
    tmpId: 't1',
    partsMeta,
    uploadedParts: [],
    ref: null,
    totalPlain: 16 * partsCount,
    totalEnc: 16 * partsCount,
    cur: null,
    nextPartIndex: partsCount,
    ends: [],
    recvAt: { id: 'recv-1', manualPaused: false },
  };
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('parte que falha estaciona com tracker registrado e retryPart reenvia a mesma parte', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts++;
      if (attempts === 1) throw new Error('transient-exhausted');
      return { msgId: 77, size: 16 };
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  const state = makeState(dir, 1);
  const isCancelled = makeCancelled();
  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => ctx.uploadTracker() && ctx.uploadTracker().partsState[0].status === 'error', 'parte em erro estacionada');
  const tracker = ctx.uploadTracker();
  assert.equal(ctx.active.has(tracker.id), true, 'tracker permanece registrado durante o park para a telemetria ler o erro vivo');
  const control = ctx.controls.get(tracker.id);
  assert.equal(typeof control.retryPart, 'function', 'controle expõe retryPart');
  assert.equal(control.retryPart(1), false, 'índice errado não resolve o park');
  assert.equal(control.retryPart(0), true, 'índice da parte estacionada resolve o park');
  await promise;
  assert.equal(attempts, 2, 'mesma parte reenviada uma vez após o clique');
  assert.equal(state.uploadedParts[0].msgId, 77);
  assert.equal(tracker.partsState[0].status, 'done');
  const checkpoint = await new UploadCheckpointStore(ctx.checkpointDir).load('/doc.bin');
  assert.equal(checkpoint.parts.length, 1, 'checkpoint gravado só após o sucesso');
});

test('park sem clique estoura o timeout, relança o erro original e preserva o checkpoint', async (t) => {
  const dir = tempDir(t);
  let attemptsPart1 = 0;
  const storage = {
    async uploadFile(_path, displayName) {
      if (displayName.endsWith('.p1.bin')) {
        attemptsPart1++;
        throw new Error('boom-original');
      }
      return { msgId: 10, size: 16 };
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage, { partRetryParkMs: 40 });
  const state = makeState(dir, 2);
  const isCancelled = makeCancelled();
  await assert.rejects(uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled), /boom-original/);
  assert.equal(attemptsPart1, 1, 'sem clique não há retentativa automática');
  const checkpoint = await new UploadCheckpointStore(ctx.checkpointDir).load('/doc.bin');
  assert.ok(checkpoint, 'checkpoint da parte vencida deve existir');
  assert.deepEqual(checkpoint.parts.map((p) => p.msgId), [10], 'só a parte com sucesso está no checkpoint');
});

test('cancelar durante o park aborta o envio sem retentar', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts++;
      throw new Error('boom');
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage, { partRetryParkMs: 60000 });
  const state = makeState(dir, 1);
  const isCancelled = makeCancelled();
  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => ctx.uploadTracker() && ctx.uploadTracker().partsState[0].status === 'error', 'park ativo');
  isCancelled.cancel();
  await assert.rejects(promise, /cancelado/);
  assert.equal(attempts, 1);
});

test('sem allowPartRetryPark a falha aborta na hora como antes', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts++;
      throw new Error('boom-now');
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage, { allowPartRetryPark: false });
  const state = makeState(dir, 1);
  const isCancelled = makeCancelled();
  await assert.rejects(uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled), /boom-now/);
  assert.equal(attempts, 1);
});
test('falha ao persistir a intenção de publicação impede SendMedia', async (t) => {
  const dir = tempDir(t);
  const checkpointAsFile = path.join(dir, 'checkpoint-as-file');
  fs.writeFileSync(checkpointAsFile, 'not-a-directory');
  let attempts = 0;
  const storage = {
    async uploadFile() { attempts++; return { msgId: 42, size: 16 }; },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage);
  ctx.checkpointDir = checkpointAsFile;
  const state = makeState(dir, 1);
  const isCancelled = makeCancelled();
  await assert.rejects(uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled));
  assert.equal(attempts, 0, 'nenhum RPC de publicação pode ocorrer sem identidade durável');
  assert.equal(state.uploadedParts.length, 0, 'nenhuma parte foi enviada sem testemunha persistida');
});

test('resultado ambiguo de commit de mídia nunca entra em retry automático nem park manual', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts++;
      throw Object.assign(new Error('socket hang up after SendMedia'), { code: 'ECONNRESET', isMediaCommitAmbiguous: true });
    },
    async deleteMessages() {},
  };
  const ctx = makeCtx(dir, storage, { partRetryParkMs: 60_000 });
  const state = makeState(dir, 1);
  await assert.rejects(uploadEncryptedParts(ctx, '/doc.bin', state, makeCancelled()), (error) => error.isMediaCommitAmbiguous === true);
  assert.equal(attempts, 1, 'não publica uma segunda mensagem com novo randomId');
  assert.equal(ctx.active.size, 0, 'falha ambígua não fica estacionada para retry cego');
});
