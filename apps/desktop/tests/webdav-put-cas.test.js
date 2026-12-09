'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { indexNodeVersionToken } = require('../src/index-store/version');

function loadPutWithFakes(t, mocks) {
  const putPath = require.resolve('../src/webdav/put.js');
  const originalLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function(request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return mocks.uploadCheckpoint || { checkpointPartsToIndexParts: (parts) => parts };
    if (parent?.filename === putPath && request === './orphans') return mocks.orphans || { deleteOrphanParts: async () => {} };
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

function makeRequest(headers) {
  const req = new EventEmitter();
  req.headers = headers;
  req.destroyed = false;
  req.aborted = false;
  req.complete = true;
  req.pause = () => {};
  req.resume = () => { req.resumed = true; };
  req.destroy = () => { req.destroyed = true; };
  return req;
}

function makeResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function makeTracker() {
  return { id: 'transfer-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} };
}

function makeContext(currentNode, onPutFile) {
  return {
    index: {
      get(path) { return path === '/doc.bin' ? currentNode() : { path: '/', type: 'dir' }; },
      putFile: onPutFile,
    },
    storage: {},
    tmpDir: 'fixture-temp-unused',
    log() {},
    onActivity() {},
    onTransferComplete() {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    _track: () => makeTracker(),
    registerTransferControl() {},
    _tmpInUse: new Set(),
  };
}

test('PUT compare-and-swap at commit rejects remote changes during part upload and only rolls back new parts', async (t) => {
  const oldNode = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
  const changedNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'remote-new-file', parts: [{ msgId: 2, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
  const newParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 } }];
  let currentNode = oldNode;
  let committed = 0;
  let oldPartsDeleted = 0;
  let checkpointRemoves = 0;
  const rolledBack = [];
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: oldNode }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = newParts;
        state.ref = { chat: { type: 'channel', id: 7 } };
        state.totalPlain = 7;
        state.totalEnc = 7;
        // A concurrent local-index/remote-sync update arrives while the fake upload is pending.
        currentNode = changedNode;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(_ctx, parts) { rolledBack.push(...parts); },
      createCheckpointStore: () => ({ async remove() { checkpointRemoves++; }, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() { oldPartsDeleted++; } },
  });
  const ctx = makeContext(() => currentNode, () => { committed++; return oldNode.parts; });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(oldNode),
    'content-length': '7',
  });
  const res = makeResponse();
  await handlePut(ctx, req, res, '/doc.bin');

  assert.equal(res.status, 412);
  assert.match(res.body, /versão remota mudou/);
  assert.equal(committed, 0, 'stale bytes must not replace the current IndexNode');
  assert.deepEqual(rolledBack, newParts, 'rollback is scoped to the newly uploaded parts');
  assert.equal(checkpointRemoves, 1);
  assert.equal(oldPartsDeleted, 0, 'previous committed parts must remain untouched');
  assert.equal(currentNode, changedNode);
});

test('PUT rejects a stale expected version before receive/encrypt/upload begins', async (t) => {
  const currentNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'current', parts: [] };
  let uploadWork = 0;
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: currentNode }),
      async receiveAndEncryptPut() { uploadWork++; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts() { uploadWork++; return { id: 'unused', started: Date.now() }; },
      async rollbackUploadedParts() {},
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
  });
  const ctx = makeContext(() => currentNode, () => { uploadWork++; return []; });
  const req = makeRequest({ 'x-televault-expected-index-version': `tv1:${'0'.repeat(64)}` });
  const res = makeResponse();
  await handlePut(ctx, req, res, '/doc.bin');

  assert.equal(res.status, 412);
  assert.equal(uploadWork, 0);
  assert.equal(req.resumed, true);
});

test('PUT grava no indice o mtime do arquivo-fonte do header, nao a hora do commit', async (t) => {
  const seen = [];
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = [{ msgId: 42, size: 7, chat: { type: 'channel', id: 7 } }];
        state.totalPlain = 7;
        state.totalEnc = 7;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts() {},
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() {} },
  });
  const ctx = makeContext(() => null, (_path, args) => { seen.push(args); return []; });
  await handlePut(ctx, makeRequest({ 'content-length': '7', 'x-televault-source-mtime-ms': '1700000000000' }), makeResponse(), '/doc.bin');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mtime, 1700000000000);

  seen.length = 0;
  await handlePut(ctx, makeRequest({ 'content-length': '7', 'x-televault-source-mtime-ms': 'abc' }), makeResponse(), '/doc.bin');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mtime, undefined, 'header invalido e ignorado (fallback para a hora do commit)');
});
