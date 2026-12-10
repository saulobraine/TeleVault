'use strict';

/**
 * Error-path hunt in WebDAV PUT/download (Onyx, complementary front):
 *
 * 1) Part boundary coinciding with backpressure: when the chunk that fills a
 *    part also saturates the write stream, handlePartBoundaryOrDrain must
 *    still own a resume path — the request must never stay paused forever
 *    waiting for a 'drain' that was registered on a finished part stream.
 * 2) Cancellation mid-chunk: destroying the request stream while
 *    receiveAndEncryptPut is processing must reject with ECONNABORTED, must
 *    not hang waiting for 'end', and must not leave encrypted part bytes
 *    counting as received content (totalPlain/hash side-effects stay
 *    attempt-local; the promise rejects).
 * 3) Download drain race: when the client socket applies backpressure and
 *    then closes, streamPartSlice's drain wait must resolve (not hang) and
 *    the download must abort without emitting a completion event.
 *
 * TEMP + fakes only.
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

// Fake part streams: write() always reports backpressure (false). drain is
// fired manually by the test; end() completes only when drain fired for that
// stream (mirrors a real WriteStream flushing before finish).
class FakePartStream extends EventEmitter {
  constructor(index) {
    super();
    this.index = index;
    this.chunks = [];
    this.ended = false;
    this.drainFired = false;
    this.endCallback = null;
  }
  write(buf) {
    this.chunks.push(Buffer.from(buf));
    return false; // saturated: caller must handlePartBoundaryOrDrain
  }
  end(cb) {
    this.ended = true;
    if (this.drainFired) { if (cb) cb(); }
    else this.endCallback = cb;
    return this;
  }
  fireDrain() {
    this.drainFired = true;
    this.emit('drain');
    if (this.endCallback) { const cb = this.endCallback; this.endCallback = null; cb(); }
  }
  destroy() { this.destroyed = true; }
}

function loadReceiveWithFakeStreams(streams) {
  const receivePath = require.resolve('../src/webdav/put-receive.js');
  const originalLoad = Module._load;
  const fakeFs = {
    ...fs,
    createWriteStream() {
      const s = new FakePartStream(streams.length);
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

function makeRig(t, receiveAndEncryptPut, { manualPaused = false } = {}) {
  const dir = tmpDir(t, 'tv-puterr-');
  const tracker = { id: 'recv-1', manualPaused, set() {} };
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
  const counts = { pauses: 0, resumes: 0 };
  req.pause = () => { counts.pauses++; req.paused = true; };
  req.resume = () => { counts.resumes++; req.paused = false; };
  req.destroy = () => { req.destroyed = true; req.emit('close'); };
  return { ctx, state, req, counts, receiveAndEncryptPut };
}

// ---- 1. boundary + drain coincidence ---------------------------------------

test('1. chunk filling the part while saturated: request resumes after that part drains', async (t) => {
  const streams = [];
  const receiveAndEncryptPut = loadReceiveWithFakeStreams(streams);
  const rig = makeRig(t, receiveAndEncryptPut);
  const promise = receiveAndEncryptPut(rig.ctx, rig.req, rig.state);

  // Exactly one part worth of plain bytes (1 MiB), every write saturated.
  rig.req.emit('data', Buffer.alloc(1024 * 1024, 0x41));
  await waitFor(() => streams.length >= 1 && streams[0].ended, 'first part finalized');

  // Let the saturated part drain; the receiver must resume the request.
  streams[0].fireDrain();
  await waitFor(() => rig.counts.resumes >= 1, 'request resumed after boundary drain');

  // Second part finishes only when the request ends.
  rig.req.emit('data', Buffer.alloc(1024, 0x42));
  rig.req.emit('end');
  await waitFor(() => streams.length >= 2 && streams[1].ended, 'second part finalized at end');
  streams[1].fireDrain();
  await settleWithin(promise, 'receive settles after boundary drain');
  assert.equal(rig.state.totalPlain, 1024 * 1024 + 1024);
});

// ---- 2. cancellation mid-chunk ---------------------------------------------

test('2. destroying the request mid-stream rejects ECONNABORTED without hanging', async (t) => {
  const streams = [];
  const receiveAndEncryptPut = loadReceiveWithFakeStreams(streams);
  const rig = makeRig(t, receiveAndEncryptPut);
  const promise = receiveAndEncryptPut(rig.ctx, rig.req, rig.state);

  rig.req.emit('data', Buffer.alloc(2048, 0x43));
  await waitFor(() => streams.length >= 1, 'part stream opened');
  // Client vanishes mid-body: no 'end' will ever arrive.
  rig.req.destroy();

  await assert.rejects(
    settleWithin(promise, 'receive rejects after destroy'),
    (err) => {
      assert.equal(err.code, 'ECONNABORTED');
      return true;
    },
  );
  assert.ok(rig.state.cur === null, 'current part detached on failure');
  assert.equal(rig.state.contentSha256, '', 'no content hash committed for an aborted body');
});

// ---- 3. download drain race -------------------------------------------------

test('3. download: socket backpressure then close settles without completion event', async (t) => {
  const dir = tmpDir(t, 'tv-dlerr-');
  const { DriveServer } = require('../src/webdav');
  const { IndexStore } = require('../src/index-store');

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  let completed = 0;
  let produced = 0;
  const storage = {
    async *readRange() {
      for (let i = 0; i < 8; i++) {
        produced++;
        yield Buffer.alloc(4096, 0x64);
      }
    },
    async uploadFile() { throw new Error('unused'); },
    async deleteMessages() {},
  };
  const ctxLike = {
    index: idx,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    log: () => {},
    onActivity: () => {},
    onTransferComplete: () => { completed++; },
    hooks: {},
    getMasterKey: () => Buffer.alloc(32, 7),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 20,
    active: new Map(),
    _tmpInUse: new Set(),
    _track(type, name, total, relPath = '') {
      const tracker = {
        id: `tx-${Math.random()}`, type, name, path: relPath, total, done: 0,
        started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(),
        set(d) { this.done = d; },
      };
      this.active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) { this.active.delete(tracker.id); },
    registerTransferControl() {},
    uploads: null,
  };
  // DriveServer needs a real pool for upload paths; download ignores it.
  const { UploadPool } = require('../src/webdav/upload-pool');
  ctxLike.uploads = new UploadPool(2, () => {});

  idx.mkdirp('/', true);
  idx.putFile('/big.bin', {
    size: 8 * 4096,
    parts: [{ msgId: 1, size: 8 * 4096 }],
    mtime: Date.now(),
  });

  const { handleGet } = require('../src/webdav/download');

  // Fake response: applies backpressure on first write, then closes.
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  let writes = 0;
  res.writeHead = () => {};
  res.write = () => {
    writes++;
    if (writes === 1) {
      // Client stalls then disconnects before any drain.
      setTimeout(() => { res.destroyed = true; res.emit('close'); }, 10);
      return false;
    }
    return true;
  };
  res.end = () => { res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };

  const req = { headers: {}, method: 'GET' };
  await settleWithin(handleGet(ctxLike, req, res, '/big.bin'), 'download settles after close during drain', 3000);
  assert.equal(completed, 0, 'aborted download must not emit transfer-complete');
  assert.ok(produced >= 1, 'at least one chunk was attempted');
});
