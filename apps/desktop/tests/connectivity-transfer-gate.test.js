'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadPool } = require('../src/webdav/upload-pool');

function makeCancelled() {
  let cancelled = false;
  const listeners = new Set();
  const predicate = () => cancelled;
  predicate.onCancel = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
  predicate.cancel = () => { cancelled = true; for (const listener of [...listeners]) listener(); };
  return predicate;
}

function createFixture(dir, waitForConnectivity, storage) {
  const active = new Map();
  const controls = new Map();
  let sequence = 0;
  return {
    active, controls, storage,
    tmpDir: path.join(dir, 'tmp'), checkpointDir: path.join(dir, 'checkpoints'),
    hooks: {}, allowPartRetryPark: true, waitForConnectivity,
    uploads: new UploadPool(1, () => {}), _tmpInUse: new Set(),
    log() {}, onActivity() {}, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1,
    _track(type, name, total, relPath = '') {
      const tracker = { id: `tx-${++sequence}`, type, name, path: relPath, total, done: 0, started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(), set(done) { this.done = done; } };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) { controls.delete(tracker.id); active.delete(tracker.id); },
    registerTransferControl(id, control) { controls.set(id, control); },
  };
}

function createState(dir) {
  const partPath = path.join(dir, 'part.bin');
  fs.writeFileSync(partPath, Buffer.from('encrypted-part'));
  return {
    fileId: 'file-connectivity', fileKey: Buffer.alloc(32, 3),
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' }, startEpoch: 1,
    partSizeMib: 1, contentSha256: 'a'.repeat(64), tmpId: 't1',
    partsMeta: [{ filePath: partPath, stream: null, enc: null, partIndex: 0, plainSize: 14, encSize: 14 }],
    uploadedParts: [], ref: null, totalPlain: 14, totalEnc: 14,
    cur: null, nextPartIndex: 1, ends: [], recvAt: { id: 'recv', manualPaused: false },
  };
}

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-connectivity-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function awaitWithKeepAlive(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('upload PUT parks at the send boundary while offline and continues from the same part after recovery', async (t) => {
  const dir = createTempDir(t);
  let release;
  let gateEntered = false;
  const gate = new Promise((resolve) => { release = resolve; });
  let sent = 0;
  const storage = {
    async uploadFile() { sent += 1; return { msgId: 321, size: 14 }; },
    async deleteMessages() {},
  };
  let available = false;
  const ctx = createFixture(dir, async () => { gateEntered = true; await gate; }, storage);
  ctx.isConnectivityAvailable = () => available;
  const state = createState(dir);
  const pending = uploadEncryptedParts(ctx, '/doc.bin', state, makeCancelled());
  const deadline = Date.now() + 3000;
  while (!gateEntered && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(gateEntered, true, 'upload reached the connectivity gate');
  assert.equal(sent, 0, 'no Telegram upload starts while offline');
  const tracker = [...ctx.active.values()][0];
  assert.equal(tracker.connectivityPaused, true, 'transfer telemetry exposes a connectivity pause');
  available = true;
  release();
  await pending;
  assert.equal(sent, 1, 'same pending part starts once after reconnection');
  assert.deepEqual(state.uploadedParts.map((part) => part.msgId), [321]);
});

test('network failure auto-resumes the current logical part only after connectivity returns', async (t) => {
  const dir = createTempDir(t);
  let available = true;
  let release;
  let gateEntered = false;
  const gate = new Promise((resolve) => { release = resolve; });
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts += 1;
      if (attempts === 1) {
        available = false;
        throw Object.assign(new Error('host is unreachable'), { code: 'EHOSTUNREACH' });
      }
      return { msgId: 654, size: 14 };
    },
    async deleteMessages() {},
  };
  const ctx = createFixture(dir, async () => {
    if (!available) { gateEntered = true; await gate; }
  }, storage);
  ctx.isConnectivityAvailable = () => available;
  const state = createState(dir);
  const pending = uploadEncryptedParts(ctx, '/doc.bin', state, makeCancelled());
  const deadline = Date.now() + 3000;
  while (!gateEntered && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(gateEntered, true, 'failed part waits for network recovery');
  assert.equal(attempts, 1, 'no rapid retry while disconnected');
  const tracker = [...ctx.active.values()][0];
  assert.equal(tracker.connectivityPaused, true);
  const control = ctx.controls.get(tracker.id);
  assert.equal(control.pause(), true, 'manual pause can be requested while offline');
  available = true;
  release();
  const manualPauseDeadline = Date.now() + 3000;
  while (!tracker.manualPaused && Date.now() < manualPauseDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(tracker.manualPaused, true, 'reconnection must not override a manual pause');
  assert.equal(attempts, 1, 'part remains paused until the user resumes');
  control.resume();
  await pending;
  assert.equal(attempts, 2, 'only the pending part is retried');
  assert.deepEqual(state.uploadedParts.map((part) => part.msgId), [654]);
});

test('manual resume does not clear tracker.paused while connectivityPaused is active (upload pool and download)', async () => {
  const { UploadPool } = require('../src/webdav/upload-pool');
  const pool = new UploadPool(1, () => {});
  const slot = await pool.acquire();
  slot.tracker = { paused: true, manualPaused: true, connectivityPaused: true, speedBps: 0 };
  slot.setManualPause(true);
  slot.setManualPause(false);
  assert.equal(slot.tracker.manualPaused, false);
  assert.equal(slot.tracker.paused, true, 'upload tracker must stay paused while offline');
  slot.tracker.connectivityPaused = false;
  slot.resume();
  assert.equal(slot.tracker.paused, false);
  pool.release(slot);
});

test('download cancel and capTimer release parked ConnectivityMonitor waiters', async (t) => {
  const { EventEmitter } = require('node:events');
  const { ConnectivityMonitor } = require('../src/network/connectivity-monitor');
  const { handleGet } = require('../src/webdav/download');
  const monitor = new ConnectivityMonitor({ probe: async () => ({ google: false, cloudflare: false }), failureThreshold: 1 });
  t.after(() => monitor.stop());
  await monitor.checkNow();
  const active = new Map();
  const controls = new Map();
  let readRangeCancel = null;
  const node = { path: '/video.bin', type: 'file', size: 10, mtime: Date.now(), parts: [{ msgId: 1, size: 10 }] };
  const ctx = {
    active,
    index: { get: () => node },
    storage: {
      async *readRange(_part, _start, _end, _cryptoCtx, isCancelled) {
        readRangeCancel = isCancelled;
        yield Buffer.from('0123456789');
      },
    },
    getVaultEpoch: () => 1,
    getMasterKey: () => null,
    isConnectivityAvailable: () => monitor.isAvailable,
    waitForConnectivity: (isCancelled) => monitor.waitUntilAvailable(isCancelled),
    onActivity() {},
    onTransferComplete() {},
    log() {},
    _track(type, name, total, relPath) {
      const tracker = { id: 'dl-1', type, name, path: relPath, total, done: 0, started: Date.now(), speedBps: 0, set(v) { this.done = v; } };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) { controls.delete(tracker.id); active.delete(tracker.id); },
    registerTransferControl(id, control) { controls.set(id, control); },
  };
  const req = { method: 'GET', headers: {} };
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  });
  const downloadPromise = handleGet(ctx, req, res, '/video.bin');
  const deadline = Date.now() + 2000;
  while (monitor.pendingWaiters < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(monitor.pendingWaiters, 1);
  controls.get('dl-1').pause();
  controls.get('dl-1').resume();
  assert.equal(active.get('dl-1').paused, true, 'download resume must keep paused while offline');
  controls.get('dl-1').cancel();
  await downloadPromise;
  assert.equal(monitor.pendingWaiters, 0, 'cancel must release connectivity waiter');
  assert.equal(readRangeCancel, null, 'aborted before entering readRange');

  // Verify capTimer also releases parked ConnectivityMonitor waiters.
  ctx.downloadBackstopMs = 25;
  const res2 = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  });
  const capPromise = handleGet(ctx, req, res2, '/video.bin');
  const capDeadline = Date.now() + 2000;
  while (monitor.pendingWaiters < 1 && Date.now() < capDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  // download.ts intentionally calls capTimer.unref(); keep a bounded reffed timer so Node 22 stays alive until it fires.
  await awaitWithKeepAlive(capPromise, 2000, 'capTimer did not release connectivity waiter within 2000ms');
  assert.equal(monitor.pendingWaiters, 0, 'capTimer must release connectivity waiter');
});

test('offline failure park resets partEntry status to pending and signals paused stage', async (t) => {
  const dir = createTempDir(t);
  let available = true;
  let release;
  let gateEntered = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const stages = [];
  let attempts = 0;
  const storage = {
    async uploadFile() {
      attempts += 1;
      if (attempts === 1) {
        available = false;
        throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' });
      }
      return { msgId: 777, size: 14 };
    },
    async deleteMessages() {},
  };
  const ctx = createFixture(dir, async () => { if (!available) { gateEntered = true; await gate; } }, storage);
  ctx.isConnectivityAvailable = () => available;
  const state = createState(dir);
  state.progressStage = (stage) => stages.push(stage);
  const pending = uploadEncryptedParts(ctx, '/doc.bin', state, makeCancelled());
  const deadline = Date.now() + 3000;
  while (!gateEntered && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  const tracker = [...ctx.active.values()][0];
  assert.equal(tracker.partsState[0].status, 'pending');
  assert.equal(tracker.partsState[0].error, undefined);
  assert.ok(stages.includes('paused'));
  available = true;
  release();
  await pending;
});
