'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

const { EventEmitter } = require('node:events');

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

function makeContext(currentNode, onPutFile, flags = {}) {
  return {
    index: {
      get(p) { return p === '/doc.bin' ? currentNode() : { path: '/', type: 'dir' }; },
      putFile: onPutFile,
    },
    storage: {},
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preserve-')),
    log() {},
    onActivity() {},
    onTransferComplete() {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    preserveReplacedParts: flags.preserve === true,
    uploads: { acquire: async () => ({}), acquireSendSlot: async () => ({}), release() {} },
    _track: () => ({ id: 't', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} }),
    registerTransferControl() {},
    _tmpInUse: new Set(),
  };
}

test('preserveReplacedParts=true retains old parts after commit (no deleteOrphanParts)', async (t) => {
  const oldNode = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
  const newNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'new-file', parts: [{ msgId: 42, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
  let currentNode = oldNode;
  let committed = 0;
  let oldPartsDeleted = 0;
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: oldNode }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 9; state.totalEnc = 9; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = newNode.parts;
        state.ref = { chat: { type: 'channel', id: 7 } };
        state.totalPlain = 9;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts() {},
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() { oldPartsDeleted++; } },
  });
  const ctx = makeContext(() => currentNode, () => { committed++; currentNode = newNode; return oldNode.parts; }, { preserve: true });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(oldNode),
    'content-length': '9',
  });
  const res = makeResponse();
  await handlePut(ctx, req, res, '/doc.bin');

  assert.equal(res.status, 204);
  assert.equal(committed, 1);
  assert.equal(oldPartsDeleted, 0, 'preserved old parts must survive for a later confirmed cleanup');
  assert.equal(currentNode, newNode);
});
