'use strict';

// Regression pin (cycle-15 fiscalizacao, ApexDev): a queued/cancelled PUT must
// not leak its tracker into server.active on the handlePut path.
//
// Contract under test ('cancelamento enfileirado nao vaza tracker em
// server.active' via put.ts/handlePut), complementary to Quill's slot fix and
// to put-queued-tracker.test.js (which pins the UPLOAD-phase queued tracker
// via uploadEncryptedParts directly):
//
//  - The single tracker is born 'recebendo' in handlePut (put.ts:277), is
//    converted to 'aguardando-cripto' while the crypto license is contended
//    (put.ts:333-339), and is REUSED as uploadTracker (put.ts:280/342).
//  - receiveAndEncryptPut therefore SKIPS its _untrack(recvAt) when
//    uploadTracker === recvAt (put-receive.ts:190), trusting the upload
//    phase (runUploadWithSlot finally / queued-cancel catch in put-upload.ts)
//    to untrack the same object.
//  - A cancel landing BEFORE the upload phase (during the crypto wait or
//    during receive/encrypt) never reaches uploadEncryptedParts, and
//    handlePutFailure/finally do not untrack either — the guard at
//    put-receive.ts:190 is the only untrack site on that path, and it is
//    skipped. The tracker leaks in server.active forever.
//  - The crypto license leaks on the same paths: releaseCrypto() runs only
//    on the happy path (put.ts:354); a receive failure/cancel throws past
//    it, and a cancel during acquireCrypto() has no waiter removal at all
//    (UploadPool.acquireCrypto queues forever; cf. removeQueuedWaiter for
//    slots, which has no crypto counterpart).
//
// TEMP + fakes only; never real profile/network/Telegram. Real UploadPool,
// real compiled put.js/put-receive.js/put-upload.js where feasible.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { UploadPool } = require('../src/webdav/upload-pool');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-recvleak-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeReqRes() {
  const req = new EventEmitter();
  req.headers = { 'content-length': '7' };
  req.destroyed = false;
  req.aborted = false;
  req.complete = true;
  req.pause = () => {};
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; };
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return { req, res };
}

// Real active-map semantics mirroring server.ts:253-261 (_track/_untrack).
function makeCtx(dir, pool) {
  const active = new Map();
  const controls = new Map();
  let seq = 0;
  return {
    active,
    controls,
    index: {
      get: (p) => (p === '/' ? { path: '/', type: 'dir' } : null),
      putFile: () => [],
    },
    storage: {
      uploadFile: async () => ({ msgId: 1, size: 7 }),
      deleteMessages: async () => {},
    },
    hooks: {},
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    uploads: pool,
    log: () => {},
    onActivity: () => {},
    onTransferComplete: () => {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 20,
    _tmpInUse: new Set(),
    _track(type, name, total, relPath = '') {
      seq++;
      const tracker = {
        id: `tx-${seq}`, type, name, path: relPath, total, done: 0,
        started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(),
        manualPaused: false, paused: false,
        set(done) { this.done = done; },
      };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) {
      controls.delete(tracker.id);
      active.delete(tracker.id);
    },
    registerTransferControl(id, control) { controls.set(id, control); },
    requestCacheReclaim: () => {},
  };
}

function loadHandlePut(t, mocks) {
  const putPath = require.resolve('../src/webdav/put.js');
  const originalLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function (request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return { checkpointPartsToIndexParts: (c) => c.parts };
    if (parent?.filename === putPath && request === './orphans') return { deleteOrphanParts: async () => [] };
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

async function tick(ms = 60) {
  await new Promise((r) => setTimeout(r, ms));
}

// --- Scenario A: cancel during receive/encrypt (tracker reused as uploadTracker).
// receiveAndEncryptPut is the REAL implementation, so its finally guard
// (put-receive.ts:190) runs: uploadTracker === recvAt => _untrack skipped.
// The PUT then dies in handlePutFailure without ever reaching
// uploadEncryptedParts, which is the phase that owns the untrack after reuse.
// Contract: server.active must be empty once handlePut settles.
test('cancel durante a cifra nao vaza o tracker reutilizado em server.active', async (t) => {
  const dir = tempDir(t);
  const pool = new UploadPool(1, () => {});
  assert.equal(pool.cryptoLimit, 2);
  const ctx = makeCtx(dir, pool);
  const { handlePut } = require('../src/webdav/put.js');
  const { req, res } = makeReqRes();

  const promise = handlePut(ctx, req, res, '/doc.bin');
  // Let the tracker be born, convert to aguardando-cripto and license, and
  // let receiveAndEncryptPut park on the request body (no data/end yet).
  await tick(80);
  assert.equal(ctx.active.size, 1, 'tracker unico visivel durante a recepcao');
  const [tracker] = [...ctx.active.values()];
  const control = ctx.controls.get(tracker.id);
  assert.ok(control && typeof control.cancel === 'function', 'controle de cancelamento registrado na entrada');

  control.cancel();
  // The fake req never emits data, so the real receive loop only observes the
  // abort via req error/aborted/close. triggerAbort(true) destroys req/res;
  // emulate the socket teardown the real HTTP layer would deliver.
  req.emit('aborted');
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'ECONNABORTED');
    return true;
  });

  assert.equal(ctx.active.size, 0, 'cancel na cifra nao pode vazar tracker em server.active');
  assert.equal(ctx.controls.has(tracker.id), false, 'controle do tracker cancelado deve sair do mapa');
  assert.equal(pool.cryptoInFlight, 0, 'licenca de cripto nao pode vazar no cancel da cifra');
});

// --- Scenario B: cancel while queued for the crypto license (pre-phase-1 slot).
// cryptoLimit=2 with both licenses held: the third PUT parks inside
// acquireCrypto() — BEFORE receiveAndEncryptPut and BEFORE any slot wait.
// Its tracker is already visible as aguardando-cripto. The user cancels via
// the registered control. Contract: handlePut settles rejected, the tracker
// leaves server.active, and no crypto waiter is left stranded.
test('cancel enfileirado na licenca de cripto nao vaza tracker nem waiter', async (t) => {
  const dir = tempDir(t);
  const pool = new UploadPool(1, () => {});
  assert.equal(pool.cryptoLimit, 2);
  const held1 = await pool.acquireCrypto();
  const held2 = await pool.acquireCrypto();
  assert.equal(pool.cryptoInFlight, 2);

  const ctx = makeCtx(dir, pool);
  let receiveCalls = 0;
  const handlePut = loadHandlePut(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut() { receiveCalls++; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts() { return { id: 'up', started: Date.now() }; },
      async rollbackUploadedParts() { return []; },
      createCheckpointStore: () => ({ remove: async () => {}, load: async () => null }),
    },
  });
  const { req, res } = makeReqRes();
  const promise = handlePut(ctx, req, res, '/doc.bin');
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });

  await tick(80);
  assert.equal(settled, false, 'PUT enfileirado na licenca nao assentou sozinho');
  assert.equal(ctx.active.size, 1, 'tracker do PUT enfileirado visivel em server.active');
  const [tracker] = [...ctx.active.values()];
  assert.equal(tracker.phase, 'aguardando-cripto', 'tracker convertido p/ aguardando-cripto enquanto espera a licenca');
  const control = ctx.controls.get(tracker.id);
  assert.ok(control && typeof control.cancel === 'function');

  control.cancel();
  req.emit('aborted');
  await tick(120);
  // Tolerate either outcome shape, but the tracker/waiter contract is strict.
  t.diagnostic(`pos-cancel: settled=${settled} active=${ctx.active.size} cryptoInFlight=${pool.cryptoInFlight} receiveCalls=${receiveCalls}`);
  assert.equal(ctx.active.size, 0, 'cancel enfileirado nao pode vazar tracker em server.active');
  assert.equal(receiveCalls, 0, 'PUT cancelado na fila nunca cifra');

  // Freeing licenses must not resurrect the cancelled waiter into a send.
  held1();
  held2();
  await tick(80);
  assert.equal(pool.cryptoInFlight, 0, 'nenhuma licenca fantasma apos liberar as retidas');
  assert.equal(ctx.active.size, 0, 'tracker nao ressuscita apos o grant tardio');
  await promise.catch(() => {});
});
