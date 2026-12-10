'use strict';
// Product-level proof: handlePut must release the crypto license when
// encryption ends, BEFORE uploadEncryptedParts waits for an upload slot.
// With the license held across the upload call, parked PUTs exhaust all
// 2*transfers licenses and starve every later PUT's encryption.
// TEMP + fakes only (same mock harness as webdav-crypto-gate).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { UploadPool } = require('../src/webdav/upload-pool');

let putPath;
let origLoad;

function loadHandlePut(t, mocks) {
  putPath = require.resolve('../src/webdav/put.js');
  origLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function (request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return { checkpointPartsToIndexParts: (p) => p };
    if (parent?.filename === putPath && request === './orphans') return { deleteOrphanParts: async () => {} };
    return origLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = origLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

function makeReqRes() {
  const req = new EventEmitter();
  req.headers = {};
  req.destroyed = false;
  req.aborted = false;
  req.complete = true;
  req.pause = () => {};
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; };
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (s) => { res.status = s; };
  res.end = () => { res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return { req, res };
}

function makeCtx(pool) {
  return {
    index: {
      get: (p) => (p === '/' ? { path: '/', type: 'dir' } : null),
      putFile: () => [],
    },
    storage: { uploadFile: async () => ({ msgId: 1 }), deleteMessages: async () => {} },
    hooks: {},
    tmpDir: os.tmpdir(),
    log: () => {},
    onActivity: () => {},
    onTransferComplete: () => {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 20,
    uploads: pool,
    _track: () => ({ id: 't', set() {}, manualPaused: false, started: Date.now() }),
    _untrack: () => {},
    _tmpInUse: new Set(),
    registerTransferControl: () => {},
    requestCacheReclaim: () => {},
  };
}

async function tick(ms = 60) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test('release: licenca de cripto liberada ao fim da cifra, antes do slot de upload', async (t) => {
  const pool = new UploadPool(4, () => {});
  assert.equal(pool.cryptoLimit, 8);

  let releaseUploads;
  const uploadGate = new Promise((resolve) => { releaseUploads = resolve; });
  let encryptStarted = 0;
  let uploadStarted = 0;

  const putReceiveMock = {
    validatePutTarget: () => ({ ok: true, existing: null }),
    receiveAndEncryptPut: async (ctx, req, state) => {
      encryptStarted += 1;
      state.totalPlain = 1;
      state.totalEnc = 1;
      state.uploadedParts = [];
      state.partsMeta = [];
    },
    cleanupPutParts: () => {},
  };
  const putUploadMock = {
    uploadEncryptedParts: async () => {
      uploadStarted += 1;
      await uploadGate;
      return { id: 'up', started: Date.now() };
    },
    rollbackUploadedParts: async () => {},
    createCheckpointStore: () => ({ remove: async () => {}, load: async () => null }),
  };
  const handlePut = loadHandlePut(t, { putReceive: putReceiveMock, putUpload: putUploadMock });
  const ctx = makeCtx(pool);

  const N = 10;
  const inFlight = [];
  for (let i = 0; i < N; i += 1) {
    const { req, res } = makeReqRes();
    inFlight.push(handlePut(ctx, req, res, `/f${i}.bin`));
  }
  await tick(150);

  t.diagnostic(
    `encryptStarted=${encryptStarted} uploadStarted=${uploadStarted} cryptoInFlight=${pool.cryptoInFlight}`,
  );
  // The fix: encryption finished for every PUT (no license starvation) even
  // though every upload is still parked inside uploadEncryptedParts.
  assert.equal(encryptStarted, N, 'todas asPUTs deveriam cifrar sem esperar slot');
  assert.equal(uploadStarted, N);
  assert.equal(pool.cryptoInFlight, 0, 'licenca retida durante o envio: deadlock de fila');

  releaseUploads();
  await Promise.all(inFlight);
  assert.equal(pool.cryptoInFlight, 0);
});
