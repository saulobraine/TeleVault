'use strict';

/**
 * CfApi Phase 2 — watcher and rename pairing, plus the bridge's concurrency
 * guard. Real temp directories for the watcher (no network, no SyncRoot), fakes
 * everywhere in the bridge.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RenamePairer, SyncRootWatcher } = require('../src/cfapi/watcher');
const { CfApiSyncBridge } = require('../src/cfapi/sync-bridge');
const { SyncStateTracker, CF_IN_SYNC_STATE, toCfInSyncState } = require('../src/cfapi/sync-state');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cfapi-')).replace(/\\/g, '/');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collect() {
  const events = [];
  return { events, onEvent: (e) => events.push(e) };
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ---- RenamePairer ------------------------------------------------------

test('pairer: same-name arrival in another directory pairs into a rename', () => {
  const pairer = new RenamePairer(250);
  pairer.seed(['/root/dirA/a.txt']);
  pairer.recordRemoval('/root/dirA/a.txt', 100);
  assert.equal(pairer.pairArrival('/root/dirB/a.txt', 200), '/root/dirA/a.txt');
  assert.equal(pairer.isKnown('/root/dirB/a.txt'), true);
  assert.equal(pairer.isKnown('/root/dirA/a.txt'), false);
});

test('pairer: unrelated trees with the same basename do not pair', () => {
  const pairer = new RenamePairer(250);
  pairer.seed(['/root/x/deep/a.txt']);
  pairer.recordRemoval('/root/x/deep/a.txt', 100);
  // Different subtree, many levels apart: must stay a create.
  assert.equal(pairer.pairArrival('/root/y/other/a.txt', 120), null);
});

test('pairer: an expired removal does not pair', () => {
  const pairer = new RenamePairer(50);
  pairer.seed(['/root/dirA/a.txt']);
  pairer.recordRemoval('/root/dirA/a.txt', 100);
  assert.equal(pairer.pairArrival('/root/dirB/a.txt', 400), null);
});

test('pairer: consumeRemoval is single-shot so a delete cannot escape later', () => {
  const pairer = new RenamePairer(250);
  pairer.seed(['/root/dirA/a.txt']);
  pairer.recordRemoval('/root/dirA/a.txt', 100);
  pairer.pairArrival('/root/dirB/a.txt', 110);
  assert.equal(pairer.consumeRemoval('/root/dirA/a.txt'), false);
});

// ---- SyncRootWatcher: cross-directory rename ---------------------------

test('watcher: cross-directory rename emits rename and no delete for the old path', async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'dirA'));
  fs.mkdirSync(path.join(root, 'dirB'));
  fs.writeFileSync(path.join(root, 'dirA', 'a.txt'), 'payload');
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, now: () => Date.now() });
  watcher.start();
  try {
    fs.renameSync(path.join(root, 'dirA', 'a.txt'), path.join(root, 'dirB', 'a.txt'));
    await sleep(700);
    const renames = events.filter((e) => e.kind === 'rename');
    const deletes = events.filter((e) => e.kind === 'delete');
    assert.equal(renames.length, 1, `expected one rename, got ${JSON.stringify(events)}`);
    assert.equal(renames[0].fromPath.replace(/\\/g, '/'), `${root}/dirA/a.txt`);
    assert.equal(renames[0].path.replace(/\\/g, '/'), `${root}/dirB/a.txt`);
    assert.deepEqual(deletes, [], `spurious delete: ${JSON.stringify(deletes)}`);
  } finally {
    watcher.stop();
    rmrf(root);
  }
});

// ---- SyncRootWatcher: bulk tree creation -------------------------------

test('watcher: a directory created with files inside is attached immediately and its files emitted', async () => {
  const root = tmpRoot();
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, now: () => Date.now() });
  watcher.start();
  try {
    // Built in one shot, before any debounce could fire.
    fs.mkdirSync(path.join(root, 'new', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'new', 'nested', 'deep.txt'), 'abc');
    await sleep(700);
    const created = events.filter((e) => e.kind === 'create').map((e) => e.path.replace(/\\/g, '/'));
    assert.ok(
      created.includes(`${root}/new/nested/deep.txt`),
      `deep.txt never emitted; got ${JSON.stringify(created)}`,
    );
  } finally {
    watcher.stop();
    rmrf(root);
  }
});

// ---- SyncRootWatcher: maxDepth on dynamic dirs -------------------------

test('watcher: maxDepth caps dynamic directory descent', async () => {
  const root = tmpRoot();
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, maxDepth: 1, recursive: false, now: () => Date.now() });
  watcher.start();
  try {
    // Created level by level with a pause, so each directory is attached
    // dynamically (a single recursive mkdir would attach only from readdir and
    // never exercise the incremental depth check).
    fs.mkdirSync(path.join(root, 'd1'));
    await sleep(250);
    fs.mkdirSync(path.join(root, 'd1', 'd2'));
    await sleep(250);
    fs.mkdirSync(path.join(root, 'd1', 'd2', 'd3'));
    await sleep(250);
    fs.writeFileSync(path.join(root, 'd1', 'd2', 'd3', 'too-deep.txt'), 'x');
    await sleep(700);

    // Root (depth 0) and d1 (depth 1) only; d2 would be depth 2.
    assert.equal(watcher.watching, 2, `descended past maxDepth: ${watcher.watching} watchers`);
    const deep = events.filter((e) => e.path.includes('too-deep.txt'));
    assert.deepEqual(deep, []);
  } finally {
    watcher.stop();
    rmrf(root);
  }
});

// ---- watcher: plain create and delete ---------------------------------

test('watcher: a create then a delete emit one of each, no rename', async () => {
  const root = tmpRoot();
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, now: () => Date.now() });
  watcher.start();
  try {
    const p = path.join(root, 'solo.txt');
    fs.writeFileSync(p, 'x');
    await sleep(400);
    fs.unlinkSync(p);
    await sleep(700);
    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes('create'), `no create in ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes('delete'), `no delete in ${JSON.stringify(kinds)}`);
    assert.ok(!kinds.includes('rename'), `unexpected rename in ${JSON.stringify(kinds)}`);
  } finally {
    watcher.stop();
    rmrf(root);
  }
});

// ---- bridge: same-path concurrency ------------------------------------

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeBridge(uploads, placeholders) {
  return new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker: new SyncStateTracker(),
    uploads,
    placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
}

test('bridge: helper constructs a working bridge (sanity)', async () => {
  const bridge = makeBridge(
    { async uploadFile() { return { fileId: 'f', encSize: 1, size: 1 }; }, async deleteFile() {}, async renameFile() {} },
    { async setInSyncState() {} },
  );
  assert.equal(await bridge.handle({ kind: 'create', path: '/root/ok', at: 1 }), 'in-sync');
});

test('bridge: an older upload finishing after a newer failure never turns green', async () => {
  const slow = deferred();
  let started = 0;
  let firstCallStarted;
  const firstStarted = new Promise((res) => { firstCallStarted = res; });
  const uploads = {
    async uploadFile() {
      started++;
      if (started === 1) {
        firstCallStarted();
        return slow.promise;
      }
      throw new Error('newer upload failed');
    },
    async deleteFile() {},
    async renameFile() {},
  };
  const writes = [];
  const placeholders = {
    async setInSyncState(p, state) { writes.push([p, state]); },
  };
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads,
    placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });

  // Wait until the older upload is actually in flight before firing the newer one.
  const older = bridge.handle({ kind: 'create', path: '/root/x.bin', at: 1000 });
  await firstStarted;
  const newer = bridge.handle({ kind: 'change', path: '/root/x.bin', at: 1001 });
  assert.equal(await newer, 'not-in-sync');
  slow.resolve({ fileId: 'fid', encSize: 1, size: 1 });
  assert.equal(await older, 'not-in-sync');
  assert.equal(tracker.stateOf('/root/x.bin'), 'not-in-sync');
  assert.ok(
    !writes.some(([, state]) => state === CF_IN_SYNC_STATE.IN_SYNC),
    `false green: ${JSON.stringify(writes)}`,
  );
});

test('bridge: a rejecting placeholder write keeps the path dirty and retryable', async () => {
  let failNext = true;
  const uploads = {
    async uploadFile() { return { fileId: 'fid', encSize: 1, size: 1 }; },
    async deleteFile() {},
    async renameFile() {},
  };
  const placeholders = {
    async setInSyncState(_p, state) {
      if (state === CF_IN_SYNC_STATE.IN_SYNC && failNext) {
        failNext = false;
        throw new Error('cldapi write failed');
      }
    },
  };
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads,
    placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
  const state = await bridge.handle({ kind: 'create', path: '/root/r.bin', at: 1000 });
  assert.equal(state, 'not-in-sync');
  assert.equal(tracker.stateOf('/root/r.bin'), 'not-in-sync');
  assert.deepEqual(tracker.pendingPaths(), ['/root/r.bin']);
  const retry = await bridge.retryPending();
  assert.deepEqual(retry, { retried: 1, recovered: 1 });
  assert.equal(tracker.stateOf('/root/r.bin'), 'in-sync');
});

test('bridge: a failed delete retries as a delete, not an upload', async () => {
  const ops = [];
  let failDelete = true;
  const uploads = {
    async uploadFile(p) { ops.push(['upload', p]); return { fileId: 'f', encSize: 1, size: 1 }; },
    async deleteFile(p) {
      ops.push(['delete', p]);
      if (failDelete) { failDelete = false; throw new Error('delete boom'); }
    },
    async renameFile(f, t) { ops.push(['rename', f, t]); },
  };
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads,
    placeholders: { async setInSyncState() {} },
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
  assert.equal(await bridge.handle({ kind: 'delete', path: '/root/gone.bin', at: 1000 }), 'not-in-sync');
  const result = await bridge.retryPending();
  assert.deepEqual(result, { retried: 1, recovered: 1 });
  assert.deepEqual(ops, [['delete', '/root/gone.bin'], ['delete', '/root/gone.bin']]);
});

test('bridge: a failed rename retries as the same rename and recovers', async () => {
  const renames = [];
  let failRename = true;
  const uploads = {
    async uploadFile() { return { fileId: 'f', encSize: 1, size: 1 }; },
    async deleteFile() {},
    async renameFile(from, to) {
      renames.push([from, to]);
      if (failRename) { failRename = false; throw new Error('rename boom'); }
    },
  };
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads,
    placeholders: { async setInSyncState() {} },
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
  assert.equal(
    await bridge.handle({ kind: 'rename', path: '/root/new.txt', fromPath: '/root/old.txt', at: 1000 }),
    'not-in-sync',
  );
  // The dirty path is the rename source, which is what retry must look up.
  assert.deepEqual(tracker.pendingPaths(), ['/root/old.txt']);
  const result = await bridge.retryPending();
  assert.deepEqual(result, { retried: 1, recovered: 1 });
  assert.deepEqual(renames, [['/root/old.txt', '/root/new.txt'], ['/root/old.txt', '/root/new.txt']]);
  assert.deepEqual(tracker.pendingPaths(), []);
  assert.equal(tracker.stateOf('/root/new.txt'), 'in-sync');
});

test('bridge: retryPending reports retried only for ops actually attempted', async () => {
  const uploads = {
    async uploadFile() { return { fileId: 'f', encSize: 1, size: 1 }; },
    async deleteFile() {},
    async renameFile() {},
  };
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads,
    placeholders: { async setInSyncState() {} },
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
  // Nothing dirty: retried must be 0, not the size of an empty table vs a seed.
  assert.deepEqual(await bridge.retryPending(), { retried: 0, recovered: 0 });
  // A path that recovered on its own is no longer dirty and must not be counted.
  await bridge.handle({ kind: 'create', path: '/root/ok.txt', at: 1000 });
  assert.deepEqual(await bridge.retryPending(), { retried: 0, recovered: 0 });
});

test('watcher win32: abre apenas 1 watch recursivo na raiz e faz zero readdirSync em subpastas placeholder', (t) => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'ConservasBraine'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Cursos', 'Modulo1'), { recursive: true });

  const watchCalls = [];
  const readdirCalls = [];
  const fakeFs = {
    watch(dir, opts, cb) {
      watchCalls.push({ dir, opts, cb });
      return { close() {} };
    },
    readdirSync(dir) {
      readdirCalls.push(dir);
      return [];
    },
    statSync(p) {
      return fs.statSync(p);
    },
  };

  const { onEvent } = collect();
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: true,
    fsOps: fakeFs,
  });

  t.after(() => {
    watcher.stop();
    rmrf(root);
  });

  watcher.start();

  assert.equal(watcher.watching, 1);
  assert.equal(watchCalls.length, 1);
  assert.equal(watchCalls[0].opts.recursive, true);
  assert.equal(readdirCalls.length, 0);
});
