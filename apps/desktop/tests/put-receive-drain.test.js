'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

class FakePartStream {
  constructor() {
    this.drainCallback = null;
    this.errorCallback = null;
  }
  write() { return false; }
  on() { return this; }
  once(event, cb) {
    if (event === 'drain') this.drainCallback = cb;
    if (event === 'error') this.errorCallback = cb;
    return this;
  }
  end(cb) { if (cb) cb(); return this; }
  destroy() {}
}

const streams = [];
function loadReceiveWithFakeStream(t) {
  const receivePath = require.resolve('../src/webdav/put-receive.js');
  const originalLoad = Module._load;
  const fakeFs = {
    ...fs,
    createWriteStream() {
      const stream = new FakePartStream();
      streams.push(stream);
      return stream;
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

function makeRig(t, receiveAndEncryptPut, manualPaused) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tracker = { id: 'recv-1', manualPaused, set() {} };
  const ctx = {
    tmpDir: dir,
    _tmpInUse: new Set(),
    _track: () => tracker,
    _untrack() {},
    log() {},
    getPartSizeMib: () => 1,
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
  const counts = { pauses: 0, resumes: 0 };
  req.pause = () => { counts.pauses++; };
  req.resume = () => { counts.resumes++; };
  return { ctx, state, req, counts, receiveAndEncryptPut };
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('drain do stream não resume a recepção quando o usuário pausou manualmente', async (t) => {
  const receiveAndEncryptPut = loadReceiveWithFakeStream(t);
  const rig = makeRig(t, receiveAndEncryptPut, true);
  const promise = rig.receiveAndEncryptPut(rig.ctx, rig.req, rig.state);
  rig.req.emit('data', Buffer.alloc(1048548, 65));
  await waitFor(() => streams[streams.length - 1] && streams[streams.length - 1].drainCallback, 'listener de drain');
  assert.equal(rig.counts.pauses, 1, 'backpressure pausa a recepção');
  streams[streams.length - 1].drainCallback();
  assert.equal(rig.counts.resumes, 0, 'pause manual do usuário vence o drain do stream');
  rig.req.emit('end');
  await promise;
});

test('drain do stream resume a recepção quando não há pause manual', async (t) => {
  const receiveAndEncryptPut = loadReceiveWithFakeStream(t);
  const rig = makeRig(t, receiveAndEncryptPut, false);
  const promise = rig.receiveAndEncryptPut(rig.ctx, rig.req, rig.state);
  rig.req.emit('data', Buffer.alloc(1048548, 65));
  await waitFor(() => streams[streams.length - 1] && streams[streams.length - 1].drainCallback, 'listener de drain');
  streams[streams.length - 1].drainCallback();
  assert.equal(rig.counts.resumes, 1, 'sem pause manual o drain retoma o fluxo');
  rig.req.emit('end');
  await promise;
});