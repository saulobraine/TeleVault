'use strict';

/**
 * Synthetic network-error hunt in WebDAV PUT/download (Onyx, complementary):
 *
 * 1) Timeout mid-part: the part write stream errors while the body is still
 *    flowing (ENOSPC-style disk failure). The receive must reject promptly
 *    with that error — never hang on 'end'/'close', never swallow it into a
 *    successful settle — and the dangling current part must be destroyed.
 * 2) Late 412: the expected-index-version flips WHILE parts upload (after
 *    receive). The PUT must answer 412, must not commit, and must roll back
 *    ONLY the parts uploaded by this attempt (checkpoint removed, journal
 *    best-effort), leaving the previously committed node untouched.
 * 3) Cancel between chunks: cancel lands after a chunk was fully processed
 *    but before the next one. The in-flight uploadFile must observe
 *    isCancelled and the receive promise must reject promptly — the pipeline
 *    must not wait for further body data that will never come (the request
 *    socket is destroyed by the cancel path).
 *
 * TEMP + fakes only; no network, no Telegram, no real profile.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function settleWithin(promise, label, ms = 3000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hang: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- shared fake part stream (mirrors a real WriteStream) ------------------

class FakePartStream extends EventEmitter {
  constructor() {
    super();
    this.writes = 0;
    this.ended = false;
    this.destroyed = false;
  }
  write() { this.writes++; return true; }
  end(cb) { this.ended = true; if (cb) cb(); return this; }
  destroy() { this.destroyed = true; }
}

function loadReceiveWithFakeStreams(streams) {
  const receivePath = require.resolve('../src/webdav/put-receive.js');
  const originalLoad = Module._load;
  const fakeFs = {
    ...fs,
    createWriteStream() {
      const s = new FakePartStream();
      streams.push(s);
      return s;
    },
  };
  Module._load = function (request, parent) {
    if (parent && parent.filename === receivePath && request === 'node:fs') return fakeFs;
    return originalLoad.apply(this, arguments);
  };
  try {
    delete require.cache[receivePath];
    return require(receivePath).receiveAndEncryptPut;
  } finally {
    Module._load = originalLoad;
  }
}

function makeRig(t, receiveAndEncryptPut) {
  const dir = tmpDir(t, 'tv-neterr-');
  const tracker = { id: 'recv-1', manualPaused: false, set() {} };
  const ctx = {
    tmpDir: dir,
    _tmpInUse: new Set(),
    _track: () => tracker,
    _untrack() {},
    getPartSizeMib: () => 1,
    log() {},
  };
  const state = {
    fileId: 'file-1',
    fileKey: Buffer.alloc(32, 1),
    wrappedKey: null,
    startEpoch: 1,
    partSizeMib: 0,
    contentSha256: '',
    tmpId: 't1',
    partsMeta: [],
    uploadedParts: [],
    ref: null,
    totalPlain: 0,
    totalEnc: 0,
    cur: null,
    nextPartIndex: 0,
    ends: [],
    recvAt: tracker,
  };
  const req = new EventEmitter();
  req.complete = false;
  req.destroyed = false;
  req.aborted = false;
  req.pause = () => {};
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; req.emit('close'); };
  return { ctx, state, req, receiveAndEncryptPut };
}

// ---- 1. part stream errors mid-body ---------------------------------------

test('1. part stream error mid-body rejects promptly (no hang, no swallow)', async (t) => {
  const streams = [];
  const receiveAndEncryptPut = loadReceiveWithFakeStreams(streams);
  const rig = makeRig(t, receiveAndEncryptPut);
  const promise = receiveAndEncryptPut(rig.ctx, rig.req, rig.state);

  rig.req.emit('data', Buffer.alloc(1024 * 1024, 0x51));
  await waitFor(() => streams.length >= 1 && streams[0].writes > 0, 'first part accepting bytes');

  const diskErr = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  streams[0].emit('error', diskErr);

  await assert.rejects(
    settleWithin(promise, 'receive rejects on part stream error'),
    (err) => {
      assert.equal(err.message, diskErr.message);
      return true;
    },
  );
  assert.equal(rig.state.cur, null, 'current part detached after stream error');
  assert.ok(streams[0].destroyed, 'failed part stream destroyed');
});

// ---- 2. late 412: version flips during part upload -------------------------

function loadPutWithFakes(t, mocks) {
  const putPath = require.resolve('../src/webdav/put.js');
  const originalLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function (request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return mocks.uploadCheckpoint || { checkpointPartsToIndexParts: (p) => p };
    if (parent?.filename === putPath && request === './orphans') return mocks.orphans || { deleteOrphanParts: async () => {} };
    if (parent?.filename === putPath && request === './orphan-journal') return mocks.orphanJournal || { OrphanDeleteJournal: class { async record() {} async discard() {} } };
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

function makePutRequest(headers) {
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

function makePutResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

test('2. late 412 during upload: no commit, rollback scoped to this attempt only', async (t) => {
  const { indexNodeVersionToken } = require('../src/index-store/version');
  const dir = tmpDir(t, 'tv-late412-');
  const oldNode = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
  const changedNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'remote-new-file', parts: [{ msgId: 2, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
  let currentNode = oldNode;
  let committed = 0;
  const rolledBack = [];
  let checkpointRemoves = 0;
  const newParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 } }];

  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: oldNode }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = newParts;
        state.ref = { type: 'channel', id: 7 };
        // Remote version moves AFTER the initial check, DURING upload.
        currentNode = changedNode;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(_ctx, parts) { rolledBack.push(...parts); return []; },
      createCheckpointStore: () => ({
        async remove() { checkpointRemoves++; },
        async load() { return null; },
      }),
    },
    orphans: { async deleteOrphanParts() { throw new Error('old-node parts must stay untouched'); } },
  });

  const ctx = {
    index: {
      get(p) { return p === '/doc.bin' ? currentNode : { path: '/', type: 'dir' }; },
      putFile() { committed++; return oldNode.parts; },
    },
    storage: { async deleteMessages() {} },
    tmpDir: dir,
    checkpointDir: path.join(dir, 'checkpoints'),
    log() {},
    onActivity() {},
    onTransferComplete() {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    uploads: { acquire: async () => ({}), acquireSendSlot: async () => ({}), release() {} },
    _track: () => ({ id: 'transfer-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} }),
    registerTransferControl() {},
    _tmpInUse: new Set(),
  };
  const req = makePutRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(oldNode),
    'content-length': '7',
  });
  const res = makePutResponse();
  await settleWithin(handlePut(ctx, req, res, '/doc.bin'), 'late-412 PUT settles');

  assert.equal(res.status, 412);
  assert.match(res.body, /versão remota mudou durante o envio/);
  assert.equal(committed, 0, 'late 412 must never commit');
  assert.deepEqual(rolledBack, newParts, 'rollback scoped to this attempt parts');
  assert.equal(checkpointRemoves, 1);
  assert.equal(currentNode, changedNode, 'winning remote node untouched');
});

// ---- 3. cancel between chunks ----------------------------------------------

test('3. cancel between chunks: in-flight upload observes cancel and settles promptly', async (t) => {
  const dir = tmpDir(t, 'tv-cxbetween-');
  const { uploadEncryptedParts } = require('../src/webdav/put-upload');
  const { UploadPool } = require('../src/webdav/upload-pool');

  let sawCancelled = false;
  let uploadCalls = 0;
  const storage = {
    async uploadFile(_path, _name, _caption, _onProgress, _ref, isCancelled) {
      uploadCalls++;
      // Synthetic network stall: blocks until the cancel lands.
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (isCancelled && isCancelled()) { sawCancelled = true; clearInterval(iv); resolve(); }
        }, 5);
      });
      throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
    },
    async deleteMessages() {},
  };

  const active = new Map();
  const controls = new Map();
  let seq = 0;
  const ctx = {
    active, controls, storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    hooks: {},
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
        set(d) { this.done = d; },
      };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tr) { controls.delete(tr.id); active.delete(tr.id); },
    registerTransferControl(id, control) { controls.set(id, control); },
  };

  const partPath = path.join(dir, 'part0.bin');
  fs.writeFileSync(partPath, Buffer.alloc(16, 1));
  const state = {
    fileId: 'file-1',
    fileKey: Buffer.alloc(32, 3),
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1,
    partSizeMib: 20,
    contentSha256: 'a'.repeat(64),
    tmpId: 't1',
    partsMeta: [{ filePath: partPath, stream: null, enc: null, partIndex: 0, plainSize: 16, encSize: 16 }],
    uploadedParts: [],
    ref: null,
    totalPlain: 16,
    totalEnc: 16,
    cur: null,
    nextPartIndex: 1,
    ends: [],
    recvAt: { id: 'recv-1', manualPaused: false },
  };

  let aborted = false;
  const listeners = new Set();
  const isCancelled = () => aborted;
  isCancelled.onCancel = (cb) => {
    if (aborted) { cb(); return () => {}; }
    listeners.add(cb);
    return () => listeners.delete(cb);
  };
  isCancelled.cancel = () => {
    if (aborted) return;
    aborted = true;
    for (const cb of [...listeners]) cb();
    listeners.clear();
  };

  const promise = uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  await waitFor(() => uploadCalls >= 1, 'uploadFile in flight');
  const uploadTracker = [...active.values()].find((x) => x.type === 'enviando');
  assert.ok(uploadTracker, 'upload tracker registered');
  const control = controls.get(uploadTracker.id);
  assert.ok(control && typeof control.cancel === 'function', 'cancel control exposed');
  control.cancel();

  await assert.rejects(
    settleWithin(promise, 'upload settles after cancel between chunks'),
    (err) => { assert.equal(err.code, 'ECONNABORTED'); return true; },
  );
  assert.equal(sawCancelled, true, 'storage observed cancellation');
  assert.equal(uploadCalls, 1, 'no retry after cancel');
});
