'use strict';

/**
 * CfApi Phase 2 — sync states, upload-time conflict policy, rename race policy,
 * and the event→state→upload bridge. No real network, no real SyncRoot, no
 * sidecar: every collaborator is a fake.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SyncStateTracker,
  CF_IN_SYNC_STATE,
  toCfInSyncState,
  decideDuringUpload,
  resolveRenameRace,
  LOCAL_EDIT_EPSILON_MS,
} = require('../src/cfapi/sync-state');

const { CfApiSyncBridge, joinSyncRoot } = require('../src/cfapi/sync-bridge');

function makeFakes() {
  const calls = { upload: [], remove: [], rename: [], inSync: [] };
  const fail = { upload: new Set(), remove: new Set(), rename: new Set() };
  return {
    calls,
    fail,
    uploads: {
      async uploadFile(p) {
        if (fail.upload.has(p)) throw new Error('upload boom');
        calls.upload.push(p);
        return { fileId: `fid:${p}`, encSize: 1024, size: 1000 };
      },
      async deleteFile(p) {
        if (fail.remove.has(p)) throw new Error('remove boom');
        calls.remove.push(p);
      },
      async renameFile(from, to) {
        if (fail.rename.has(from)) throw new Error('rename boom');
        calls.rename.push([from, to]);
      },
    },
    placeholders: {
      async setInSyncState(p, state) {
        calls.inSync.push([p, state]);
      },
    },
  };
}

function makeBridge(overrides = {}) {
  const fs = makeFakes();
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads: fs.uploads,
    placeholders: fs.placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
    ...overrides,
  });
  return { bridge, tracker, ...fs };
}

// ---- sync-state mapping -------------------------------------------------

test('sync state: maps to the cldapi numeric states', () => {
  assert.equal(toCfInSyncState('in-sync'), CF_IN_SYNC_STATE.IN_SYNC);
  assert.equal(toCfInSyncState('not-in-sync'), CF_IN_SYNC_STATE.NOT_IN_SYNC);
  assert.equal(toCfInSyncState('unknown'), CF_IN_SYNC_STATE.NONE);
});

test('sync state: tracker moves unknown -> not-in-sync -> in-sync', () => {
  const t = new SyncStateTracker();
  assert.equal(t.stateOf('/a'), 'unknown');
  t.mark('/a', 'not-in-sync', 10);
  assert.equal(t.stateOf('/a'), 'not-in-sync');
  assert.deepEqual(t.pendingPaths(), ['/a']);
  t.mark('/a', 'in-sync', 20);
  assert.equal(t.stateOf('/a'), 'in-sync');
  assert.deepEqual(t.pendingPaths(), []);
  assert.equal(t.entryOf('/a').attempts, 0);
});

test('sync state: consecutive not-in-sync marks increment attempts', () => {
  const t = new SyncStateTracker();
  t.mark('/a', 'not-in-sync', 1);
  t.mark('/a', 'not-in-sync', 2);
  assert.equal(t.entryOf('/a').attempts, 2);
});

test('sync state: move and forget keep the table consistent', () => {
  const t = new SyncStateTracker();
  t.mark('/a', 'in-sync', 1);
  t.move('/a', '/b');
  assert.equal(t.stateOf('/a'), 'unknown');
  assert.equal(t.stateOf('/b'), 'in-sync');
  t.forget('/b');
  assert.equal(t.stateOf('/b'), 'unknown');
});

// ---- conflict policy ---------------------------------------------------

test('conflict: untouched file uploads as noop', () => {
  assert.equal(decideDuringUpload({ localChangedAt: null, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }), 'noop');
});

test('conflict: local edit during upload requeues', () => {
  assert.equal(decideDuringUpload({ localChangedAt: 150, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }), 'requeue');
});

test('conflict: open handle forces requeue even without mtime bump', () => {
  assert.equal(decideDuringUpload({ localChangedAt: null, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: true }), 'requeue');
});

test('conflict: local and remote edit at once becomes a conflict copy', () => {
  assert.equal(decideDuringUpload({ localChangedAt: 160, remoteChangedAt: 170, uploadStartedAt: 100, hasOpenHandle: false }), 'conflict-copy');
});

test('conflict: remote-only edit keeps the remote version', () => {
  assert.equal(decideDuringUpload({ localChangedAt: null, remoteChangedAt: 170, uploadStartedAt: 100, hasOpenHandle: false }), 'keep-remote');
});

// A file written and discovered in the same tick must still ship: the observed
// mtime is the write we are uploading, not an edit that landed after we started.
// Regression for cfapi-periodic-scan.test.js:106 failing under CI timestamp skew.
test('conflict: mtime identical to upload start is NOT a local edit (must upload)', () => {
  assert.equal(decideDuringUpload({ localChangedAt: 100, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }), 'noop');
});

test('conflict: mtime inside the granularity epsilon is NOT a local edit', () => {
  for (const skew of [1, LOCAL_EDIT_EPSILON_MS]) {
    assert.equal(
      decideDuringUpload({ localChangedAt: 100 + skew, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }),
      'noop',
      `skew of ${skew}ms must be absorbed`,
    );
  }
});

test('conflict: mtime past the epsilon IS a local edit (must requeue)', () => {
  assert.equal(
    decideDuringUpload({ localChangedAt: 100 + LOCAL_EDIT_EPSILON_MS + 1, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }),
    'requeue',
  );
  assert.equal(decideDuringUpload({ localChangedAt: 105, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }), 'requeue');
});

test('conflict: mtime before upload start is NOT a local edit', () => {
  assert.equal(decideDuringUpload({ localChangedAt: 50, remoteChangedAt: null, uploadStartedAt: 100, hasOpenHandle: false }), 'noop');
});

test('conflict: rename race with same target applies local', () => {
  assert.equal(resolveRenameRace({ localFrom: '/a', localTo: '/b', localAt: 10, remoteFrom: '/a', remoteTo: '/b', remoteAt: 20 }), 'apply-local');
});

test('conflict: rename race with no remote side applies local', () => {
  assert.equal(resolveRenameRace({ localFrom: '/a', localTo: '/b', localAt: 10, remoteFrom: null, remoteTo: null, remoteAt: null }), 'apply-local');
});

test('conflict: simultaneous divergent renames become a conflict copy', () => {
  assert.equal(resolveRenameRace({ localFrom: '/a', localTo: '/b', localAt: 10, remoteFrom: '/a', remoteTo: '/c', remoteAt: 11 }), 'conflict-copy');
});

test('conflict: a clearly newer remote rename wins', () => {
  assert.equal(resolveRenameRace({ localFrom: '/a', localTo: '/b', localAt: 10, remoteFrom: '/a', remoteTo: '/c', remoteAt: 90000 }), 'apply-remote');
});

// ---- bridge: the three states -----------------------------------------

test('bridge: create marks NOT_IN_SYNC then IN_SYNC around the upload', async () => {
  const { bridge, tracker, calls } = makeBridge();
  const state = await bridge.handle({ kind: 'create', path: '/root/new.txt', at: 1000 });
  assert.equal(state, 'in-sync');
  assert.deepEqual(calls.upload, ['/root/new.txt']);
  assert.deepEqual(calls.inSync, [
    ['/root/new.txt', CF_IN_SYNC_STATE.NOT_IN_SYNC],
    ['/root/new.txt', CF_IN_SYNC_STATE.IN_SYNC],
  ]);
  assert.equal(tracker.stateOf('/root/new.txt'), 'in-sync');
});

test('bridge: unknown never reached the placeholder (no cldapi representation)', async () => {
  const { bridge, calls } = makeBridge();
  await bridge.handle({ kind: 'change', path: '/root/x', at: 1000 });
  assert.ok(calls.inSync.every(([, state]) => state !== CF_IN_SYNC_STATE.NONE));
});

test('bridge: failed upload stays NOT_IN_SYNC and never reports a false green', async () => {
  const fakes = makeFakes();
  fakes.fail.upload.add('/root/bad.bin');
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads: fakes.uploads,
    placeholders: fakes.placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 1000,
  });
  const state = await bridge.handle({ kind: 'create', path: '/root/bad.bin', at: 1000 });
  assert.equal(state, 'not-in-sync');
  assert.equal(tracker.stateOf('/root/bad.bin'), 'not-in-sync');
  assert.deepEqual(fakes.calls.inSync, [['/root/bad.bin', CF_IN_SYNC_STATE.NOT_IN_SYNC]]);
});

test('bridge: rename forwards and reparents the state entry', async () => {
  const { bridge, tracker, calls } = makeBridge();
  await bridge.handle({ kind: 'rename', path: '/root/two.txt', fromPath: '/root/one.txt', at: 1000 });
  assert.deepEqual(calls.rename, [['/root/one.txt', '/root/two.txt']]);
  assert.equal(tracker.stateOf('/root/one.txt'), 'unknown');
  assert.equal(tracker.stateOf('/root/two.txt'), 'in-sync');
});

test('bridge: rename conflict path keeps a sibling copy instead of clobbering', async () => {
  const { bridge, calls } = makeBridge();
  // A conflict-copy rename arrives with a distinct destination name.
  await bridge.handle({ kind: 'rename', path: '/root/two (conflito).txt', fromPath: '/root/two.txt', at: 1000 });
  assert.deepEqual(calls.rename, [['/root/two.txt', '/root/two (conflito).txt']]);
});

test('bridge: delete forwards and forgets the entry', async () => {
  const { bridge, tracker, calls } = makeBridge();
  tracker.mark('/root/gone.txt', 'in-sync', 1);
  const state = await bridge.handle({ kind: 'delete', path: '/root/gone.txt', at: 1000 });
  assert.equal(state, 'in-sync');
  assert.deepEqual(calls.remove, ['/root/gone.txt']);
  assert.equal(tracker.stateOf('/root/gone.txt'), 'unknown');
});

test('bridge: retryPending recovers only paths that succeed', async () => {
  const fakes = makeFakes();
  const tracker = new SyncStateTracker();
  fakes.fail.upload.add('/root/stuck.txt');
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    tracker,
    uploads: fakes.uploads,
    placeholders: fakes.placeholders,
    toCfInSyncState,
    log: () => {},
    now: () => 2000,
  });
  // Pendings are born from real failures, not seeded into the tracker.
  assert.equal(await bridge.handle({ kind: 'create', path: '/root/ok.txt', at: 1000 }), 'in-sync');
  assert.equal(await bridge.handle({ kind: 'create', path: '/root/stuck.txt', at: 1000 }), 'not-in-sync');
  const result = await bridge.retryPending();
  assert.deepEqual(result, { retried: 1, recovered: 0 });
  assert.equal(tracker.stateOf('/root/ok.txt'), 'in-sync');
  assert.equal(tracker.stateOf('/root/stuck.txt'), 'not-in-sync');
});

test('bridge: joinSyncRoot normalizes separators and trailing slashes', () => {
  assert.equal(joinSyncRoot('C:\\Sync\\', '\\dir\\file.txt'), 'C:/Sync/dir/file.txt');
  assert.equal(joinSyncRoot('C:/Sync', 'file.txt'), 'C:/Sync/file.txt');
});
