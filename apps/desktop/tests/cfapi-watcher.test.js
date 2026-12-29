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

/** Deterministic fs.watch substitute; disk operations remain real. */
function createManualWatcher(root, onEvent, options = {}) {
  const callbacks = new Map();
  let resolveRootScan = null;
  let rootScanDone = false;
  const rootNorm = root.replace(/\\/g, '/');
  const markRootScanned = (dir) => {
    if (dir.replace(/\\/g, '/') !== rootNorm) return;
    rootScanDone = true;
    const resolve = resolveRootScan;
    resolveRootScan = null;
    if (resolve) setImmediate(resolve);
  };
  const wrappedReaddir = async (dir, opts) => {
    try {
      return await fs.promises.readdir(dir, opts);
    } finally {
      markRootScanned(dir);
    }
  };
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: false,
    debounceMs: 15,
    now: () => Date.now(),
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir, _opts, callback) {
        callbacks.set(dir.replace(/\\/g, '/'), callback);
        return { close() { callbacks.delete(dir.replace(/\\/g, '/')); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      readdir: options.readdir ?? fs.promises.readdir.bind(fs.promises),
      statSync: fs.statSync.bind(fs),
      readdir: wrappedReaddir,
    },
    ...options,
  });
  return {
    watcher,
    notify(dir, name, eventType = 'rename') {
      const callback = callbacks.get(dir.replace(/\\/g, '/'));
      assert.ok(callback, `no watcher attached to ${dir}`);
      callback(eventType, name);
    },
    async waitForRootScan(timeoutMs = 2000) {
      if (rootScanDone) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolveRootScan = null;
          reject(new Error(`timeout waiting for initial scan of ${root}`));
        }, timeoutMs);
        resolveRootScan = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    callbacks,
  };
}

function externalFile(root, name, content = 'external payload') {
  const source = path.join(path.dirname(root), `${path.basename(root)}-outside-${name}`);
  fs.writeFileSync(source, content);
  return source;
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

test('pairer: a held arrival is claimed by a late removal and becomes one rename', () => {
  const pairer = new RenamePairer(250);
  pairer.seed(['/root/dirA/a.txt']);
  // Arrival in dirB is observed before the removal in dirA.
  assert.deepEqual(pairer.classifyArrival('/root/dirB/a.txt', 100), { from: null, wasKnown: false });
  assert.equal(pairer.hasRenameCandidate('/root/dirB/a.txt'), true);
  pairer.holdArrival('/root/dirB/a.txt', 100);
  assert.equal(pairer.recordRemoval('/root/dirA/a.txt', 180), '/root/dirB/a.txt');
  // Claimed: the release timer must not emit a create, and no delete stays pending.
  assert.equal(pairer.releaseArrival('/root/dirB/a.txt'), false);
  assert.equal(pairer.isRemovalPending('/root/dirA/a.txt'), false);
});

test('pairer: a held arrival outside the window or in an unrelated tree is not claimed', () => {
  const expired = new RenamePairer(50);
  expired.seed(['/root/dirA/a.txt']);
  expired.classifyArrival('/root/dirB/a.txt', 100);
  expired.holdArrival('/root/dirB/a.txt', 100);
  assert.equal(expired.recordRemoval('/root/dirA/a.txt', 400), null);
  assert.equal(expired.isRemovalPending('/root/dirA/a.txt'), true);

  const unrelated = new RenamePairer(250);
  unrelated.seed(['/root/x/deep/a.txt']);
  assert.equal(unrelated.hasRenameCandidate('/root/y/other/a.txt'), false);
});

test('pairer: no rename candidate means the create is never held', () => {
  const pairer = new RenamePairer(250);
  pairer.seed(['/root/dirA/other.txt']);
  assert.equal(pairer.hasRenameCandidate('/root/dirB/a.txt'), false);
});

test('pairer: clearing pending halves prevents a rename from crossing watcher sessions', () => {
  const source = '/root/dirA/a.txt';
  const target = '/root/dirB/a.txt';

  const heldArrival = new RenamePairer(250);
  heldArrival.seed([source]);
  heldArrival.classifyArrival(target, 100);
  heldArrival.holdArrival(target, 100);
  heldArrival.clearPending();
  assert.equal(heldArrival.isArrivalHeld(target), false);
  assert.equal(heldArrival.recordRemoval(source, 110), null, 'a removal after reset must not claim an old arrival');

  const pendingRemoval = new RenamePairer(250);
  pendingRemoval.seed([source]);
  pendingRemoval.recordRemoval(source, 100);
  pendingRemoval.clearPending();
  assert.equal(pendingRemoval.isRemovalPending(source), false);
  assert.equal(pendingRemoval.pairArrival(target, 110), null, 'an arrival after reset must not claim an old removal');
});

// ---- SyncRootWatcher: cross-directory rename ---------------------------

test('watcher: async scan from a stopped session cannot attach watchers after restart', async (t) => {
  const root = tmpRoot();
  const nested = path.join(root, 'late-child');
  fs.mkdirSync(nested);
  const { events, onEvent } = collect();
  let releaseFirstRead;
  let readCount = 0;
  const activeWatchers = new Set();
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: false,
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir) {
        const normalized = dir.replace(/\\\\/g, '/');
        activeWatchers.add(normalized);
        return { close() { activeWatchers.delete(normalized); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      async readdir(dir, options) {
        readCount++;
        if (readCount === 1) {
          return new Promise((resolve) => { releaseFirstRead = () => resolve(fs.readdirSync(dir, options)); });
        }
        return [];
      },
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });

  watcher.start();
  assert.equal(typeof releaseFirstRead, 'function', 'first session entered its asynchronous scan');
  watcher.stop();
  watcher.start();
  await sleep(20);
  assert.deepEqual([...activeWatchers], [root], 'only the restarted session root watcher should be active');

  releaseFirstRead();
  await sleep(40);
  assert.deepEqual([...activeWatchers], [root], 'stale scan must not attach a child watcher');
  assert.deepEqual(events, [], 'stale scan must not emit discoveries');
});

test('watcher: dynamically created junction is never watched or traversed', async (t) => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), `${path.basename(root)}-junction-target`);
  const junction = path.join(root, 'redirected');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside payload');
  const activeWatchers = new Set();
  const { events, onEvent } = collect();
  let linkError;
  try {
    fs.symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    linkError = error;
  }
  if (linkError) {
    rmrf(root);
    rmrf(outside);
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(linkError.code)) {
      t.skip(`junction creation unavailable in this Windows environment: ${linkError.code}`);
      return;
    }
    throw linkError;
  }

  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: false,
    debounceMs: 10,
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir) {
        const normalized = dir.replace(/\\\\/g, '/');
        activeWatchers.add(normalized);
        return { close() { activeWatchers.delete(normalized); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(outside); });

  watcher.start();
  await sleep(30);
  assert.deepEqual([...activeWatchers], [root.replace(/\\\\/g, '/')], 'startup traversal must skip the junction');
  fs.rmSync(junction, { recursive: true, force: true });
  fs.symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  const rootCallback = [...activeWatchers][0];
  // Trigger classification for a directory that appeared after startup.
  watcher._onRaw(rootCallback, 'redirected');
  await sleep(100);

  assert.deepEqual([...activeWatchers], [root.replace(/\\\\/g, '/')], 'dynamic junction must not receive a watcher');
  assert.deepEqual(events, [], 'files outside the SyncRoot must never be discovered');
});

test('watcher: recursive scan rejects a junction before reading its target', async (t) => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), `${path.basename(root)}-recursive-junction-target`);
  const junction = path.join(root, 'redirected');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside payload');
  try {
    fs.symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    rmrf(root);
    rmrf(outside);
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`junction creation unavailable in this Windows environment: ${error.code}`);
      return;
    }
    throw error;
  }

  const { events, onEvent } = collect();
  let reads = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: true,
    fsOps: {
      watch() { return { close() {} }; },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      async readdir(dir, options) {
        reads++;
        return fs.promises.readdir(dir, options);
      },
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(outside); });

  watcher.start();
  await watcher._scanNewDirectory(junction, 1, watcher._sessionId);

  assert.equal(reads, 0, 'recursive scan must reject the junction before readdir');
  assert.deepEqual(events, [], 'files outside the SyncRoot must never be discovered');
});

test('watcher: recursive discovery ignores nested junction entries instead of emitting them as files', async (t) => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), `${path.basename(root)}-nested-junction-target`);
  const added = path.join(root, 'added');
  fs.mkdirSync(added);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside payload');
  try {
    fs.symlinkSync(outside, path.join(added, 'redirected'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    rmrf(root);
    rmrf(outside);
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`junction creation unavailable in this Windows environment: ${error.code}`);
      return;
    }
    throw error;
  }

  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: true,
    isPlaceholder: async () => false,
    fsOps: {
      watch() { return { close() {} }; },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(outside); });

  watcher.start();
  await watcher._scanNewDirectory(added, 1, watcher._sessionId);

  assert.deepEqual(events, [], 'a junction entry must not be emitted as a file or traversed');
});

test('watcher: reparse probes are bounded and concurrent for large directories', async (t) => {
  const root = tmpRoot();
  const entries = Array.from({ length: 40 }, (_, index) => ({
    name: `file-${String(index).padStart(3, '0')}.txt`,
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  }));
  let active = 0;
  let peak = 0;
  let calls = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent() {},
    recursive: false,
    fsOps: {
      watch() { return { close() {} }; },
      async readdir() { return entries; },
      async lstat() {
        active++;
        calls++;
        peak = Math.max(peak, active);
        await sleep(5);
        active--;
        return { isSymbolicLink: () => false, isDirectory: () => false };
      },
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });

  watcher.start();
  const deadline = Date.now() + 2000;
  while (calls < entries.length && Date.now() < deadline) await sleep(5);

  assert.equal(calls, entries.length, 'every regular Dirent must still receive a current-path lstat');
  assert.ok(peak > 1, `probes should overlap; peak concurrency was ${peak}`);
  assert.ok(peak <= 16, `probe concurrency must remain bounded at 16; peak was ${peak}`);
});

test('watcher: concurrent directory scans share one global reparse-probe limit', async (t) => {
  const root = tmpRoot();
  let active = 0;
  let peak = 0;
  let calls = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent() {},
    recursive: true,
    fsOps: {
      watch() { return { close() {} }; },
      async lstat() {
        active++;
        calls++;
        peak = Math.max(peak, active);
        await sleep(8);
        active--;
        return { isSymbolicLink: () => false };
      },
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });

  watcher.start();
  const sessionId = watcher._sessionId;
  const makeEntries = (prefix) => Array.from({ length: 48 }, (_, index) => ({
    name: `${prefix}-${index}.txt`,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }));

  await Promise.all([
    watcher._probeReparsePoints(root, makeEntries('first'), sessionId),
    watcher._probeReparsePoints(root, makeEntries('second'), sessionId),
  ]);

  assert.equal(calls, 96, 'both scans must finish every eligible probe');
  assert.ok(peak > 1, 'independent scans should overlap');
  assert.ok(peak <= 16, `global probe concurrency exceeded 16: ${peak}`);
  assert.equal(watcher._activeReparseProbes, 0, 'all acquired slots must be released');
});

test('watcher: stopping a session wakes queued reparse probes without leaking slots', async (t) => {
  const root = tmpRoot();
  let active = 0;
  let calls = 0;
  let releaseProbes;
  const probeGate = new Promise((resolve) => { releaseProbes = resolve; });
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent() {},
    recursive: true,
    fsOps: {
      watch() { return { close() {} }; },
      async lstat() {
        active++;
        calls++;
        await probeGate;
        active--;
        return { isSymbolicLink: () => false };
      },
    },
  });
  t.after(() => { watcher.stop(); releaseProbes(); rmrf(root); });

  watcher.start();
  const entries = Array.from({ length: 40 }, (_, index) => ({
    name: `queued-${index}.txt`,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }));
  const scan = watcher._probeReparsePoints(root, entries, watcher._sessionId);
  const deadline = Date.now() + 2000;
  while (calls < 16 && Date.now() < deadline) await sleep(2);
  assert.equal(calls, 16, 'the first 16 probes should occupy all slots');

  watcher.stop();
  await sleep(5);
  assert.equal(watcher._reparseProbeWaiters.length, 0, 'stop must wake and drain queued waiters');
  assert.equal(calls, 16, 'stopped scans must not start additional filesystem probes');

  releaseProbes();
  await scan;
  assert.equal(active, 0, 'in-flight filesystem probes must settle');
  assert.equal(watcher._activeReparseProbes, 0, 'settled probes must release all slots');
});

test('watcher: restart transfers probe capacity from a canceled scan to three new concurrent scans', async (t) => {
  const root = tmpRoot();
  let oldActive = 0;
  let newActive = 0;
  let totalActive = 0;
  let peak = 0;
  let oldCalls = 0;
  let newCalls = 0;
  let releaseOld;
  let releaseNew;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const newGate = new Promise((resolve) => { releaseNew = resolve; });
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent() {},
    recursive: true,
    fsOps: {
      watch() { return { close() {} }; },
      async lstat(target) {
        totalActive++;
        peak = Math.max(peak, totalActive);
        if (target.includes('old-')) {
          oldActive++;
          oldCalls++;
          await oldGate;
          oldActive--;
        } else {
          newActive++;
          newCalls++;
          await newGate;
          newActive--;
        }
        totalActive--;
        return { isSymbolicLink: () => false };
      },
    },
  });
  t.after(() => { watcher.stop(); releaseOld(); releaseNew(); rmrf(root); });

  const makeEntries = (prefix) => Array.from({ length: 40 }, (_, index) => ({
    name: `${prefix}-${index}.txt`,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }));
  const waitFor = async (predicate, message) => {
    const deadline = Date.now() + 2000;
    while (!predicate() && Date.now() < deadline) await sleep(2);
    assert.ok(predicate(), message);
  };

  watcher.start();
  const oldSession = watcher._sessionId;
  const oldScan = watcher._probeReparsePoints(root, makeEntries('old'), oldSession);
  await waitFor(() => oldCalls === 16, 'old session did not occupy all probe slots');

  watcher.stop();
  watcher.start();
  const newSession = watcher._sessionId;
  const newScans = ['new-a', 'new-b', 'new-c'].map((prefix) =>
    watcher._probeReparsePoints(root, makeEntries(prefix), newSession));
  await sleep(10);

  assert.equal(oldCalls, 16, 'canceled waiters must not start old-session filesystem work');
  assert.equal(newCalls, 0, 'new session must wait while old in-flight probes own all slots');
  assert.equal(watcher._activeReparseProbes, 16, 'old in-flight reservations remain accounted during restart');

  releaseOld();
  await waitFor(() => newCalls === 16, 'new session did not receive released probe capacity');
  assert.equal(peak, 16, 'slot handoff must not briefly exceed the global limit');

  releaseNew();
  await Promise.all([oldScan, ...newScans]);

  assert.equal(oldCalls, 16, 'old scan must stop after its original in-flight probes settle');
  assert.equal(newCalls, 120, 'all three new scans must complete every eligible probe');
  assert.equal(totalActive, 0, 'all filesystem probes must settle');
  assert.equal(oldActive, 0);
  assert.equal(newActive, 0);
  assert.equal(watcher._activeReparseProbes, 0, 'restart must not leak reservations');
  assert.equal(watcher._reparseProbeWaiters.length, 0, 'restart must drain all waiters');
});

test('watcher: stop immediately after a probe-slot handoff returns the granted reservation', async (t) => {
  const root = tmpRoot();
  let calls = 0;
  let active = 0;
  let releaseProbes;
  const probeGate = new Promise((resolve) => { releaseProbes = resolve; });
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent() {},
    recursive: true,
    fsOps: {
      watch() { return { close() {} }; },
      async lstat() {
        calls++;
        active++;
        await probeGate;
        active--;
        return { isSymbolicLink: () => false };
      },
    },
  });
  t.after(() => { watcher.stop(); releaseProbes(); rmrf(root); });

  watcher.start();
  const sessionId = watcher._sessionId;
  const inFlight = Array.from({ length: 16 }, (_, index) =>
    watcher._isReparsePoint(path.join(root, `active-${index}.txt`), undefined, sessionId));
  const deadline = Date.now() + 2000;
  while (calls < 16 && Date.now() < deadline) await sleep(2);
  assert.equal(calls, 16, 'all probe slots should be occupied');

  const grantedBeforeStop = watcher._isReparsePoint(path.join(root, 'granted.txt'), undefined, sessionId);
  assert.equal(watcher._reparseProbeWaiters.length, 1, 'the extra probe must wait for a slot');

  const releaseSlot = watcher._releaseReparseProbeSlot.bind(watcher);
  let stoppedOnHandoff = false;
  watcher._releaseReparseProbeSlot = () => {
    releaseSlot();
    if (!stoppedOnHandoff) {
      stoppedOnHandoff = true;
      watcher.stop();
    }
  };

  // The first release grants the queued waiter; stop() runs synchronously before
  // that waiter's promise continuation can re-check its now-stale session.
  releaseProbes();
  await Promise.all([...inFlight, grantedBeforeStop]);

  assert.equal(stoppedOnHandoff, true, 'test must stop in the grant/continuation interleaving');
  assert.equal(calls, 16, 'a granted-but-canceled waiter must not start lstat');
  assert.equal(active, 0, 'all already-started probes must settle');
  assert.equal(watcher._activeReparseProbes, 0, 'the canceled granted reservation must be returned');
  assert.equal(watcher._reparseProbeWaiters.length, 0, 'no queued waiters may survive stop');
});

test('watcher: reparse probe catches junctions even when Dirent reports neither directory nor symlink', async (t) => {
  const root = tmpRoot();
  const added = path.join(root, 'added');
  fs.mkdirSync(added);
  const events = [];
  const lstatCalls = [];
  const statCalls = [];
  const watchCalls = [];
  const normalize = (value) => value.split(path.sep).join('/');
  const fakeJunction = (name) => ({
    name,
    isDirectory: () => false,
    isFile: () => false,
    isSymbolicLink: () => false,
  });
  const regularFile = { name: 'ordinary.txt', isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent: (event) => events.push(event),
    recursive: false,
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir) {
        watchCalls.push(dir);
        return { close() {} };
      },
      async readdir(dir) {
        if (normalize(dir) === normalize(root)) return [fakeJunction('root-junction'), regularFile];
        if (normalize(dir) === normalize(added)) return [fakeJunction('nested-junction')];
        throw new Error(`unexpected traversal into ${dir}`);
      },
      async lstat(target) {
        lstatCalls.push(target);
        if (target.endsWith('junction')) return { isSymbolicLink: () => true };
        return { isSymbolicLink: () => false };
      },
      async stat(target) {
        statCalls.push(target);
        throw new Error(`stat must not follow junction: ${target}`);
      },
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });

  watcher.start();
  assert.equal(await watcher._isReparsePoint(path.join(root, 'ordinary.txt'), regularFile, watcher._sessionId), false);
  assert.ok(lstatCalls.some((target) => normalize(target) === normalize(path.join(root, 'ordinary.txt'))), 'a regular Dirent must still be revalidated against the current path');
  const deadline = Date.now() + 1000;
  while (!lstatCalls.some((target) => normalize(target) === normalize(path.join(root, 'ordinary.txt'))) && Date.now() < deadline) await sleep(5);
  await watcher._scanNewDirectory(added, 1, watcher._sessionId);

  assert.ok(lstatCalls.some((target) => normalize(target) === normalize(path.join(root, 'root-junction'))));
  assert.ok(lstatCalls.some((target) => normalize(target) === normalize(path.join(added, 'nested-junction'))));
  assert.deepEqual(statCalls, [], 'stat must never follow an entry whose lstat identifies a reparse point');
  assert.deepEqual(watchCalls, [root], 'junctions must never receive their own watcher');
  assert.deepEqual(events, [], 'junction targets must never be emitted as ordinary files');
});

test('watcher: file symlink is identified as a reparse point', async (t) => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), `${path.basename(root)}-file-link-target.txt`);
  const link = path.join(root, 'redirected.txt');
  fs.writeFileSync(outside, 'outside payload');
  const { events, onEvent } = collect();
  let onRaw = null;
  const lstatCalls = [];
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: false,
    debounceMs: 1,
    isPlaceholder: async () => false,
    fsOps: {
      watch(_dir, _options, listener) { onRaw = listener; return { close() {} }; },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      async lstat(target) {
        lstatCalls.push(target);
        return fs.promises.lstat(target);
      },
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(outside); });

  watcher.start();
  assert.equal(typeof onRaw, 'function', 'root watcher must be attached before injecting the notification');
  try {
    fs.symlinkSync(outside, link, 'file');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`file symlink creation unavailable in this Windows environment: ${error.code}`);
      return;
    }
    throw error;
  }
  const staleRegularDirent = {
    name: 'redirected.txt',
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  };
  assert.equal(await watcher._isReparsePoint(link, staleRegularDirent, watcher._sessionId), true, 'lstat must reject a file replaced after readdir even when the stale Dirent says regular file');
  assert.ok(lstatCalls.some((target) => target === link), 'the active-session assertion must actually execute lstat');
  onRaw('rename', 'redirected.txt');
  await sleep(30);
  assert.deepEqual(events, [], 'a file symlink reported by fs.watch must never be emitted as an in-root file');
});

test('watcher: lstat failure fails closed and does not recurse into an unverified directory', async (t) => {
  const root = tmpRoot();
  const nested = path.join(root, 'possibly-redirected');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'must-not-be-discovered.txt'), 'payload');
  const activeWatchers = new Set();
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    recursive: false,
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir) {
        const normalized = dir.replace(/\\/g, '/');
        activeWatchers.add(normalized);
        return { close() { activeWatchers.delete(normalized); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      async lstat() { throw Object.assign(new Error('probe denied'), { code: 'EACCES' }); },
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });

  watcher.start();
  await sleep(40);

  assert.deepEqual([...activeWatchers], [root], 'only the trusted SyncRoot itself may be watched');
  assert.deepEqual(events, [], 'contents of an unverified directory must not be discovered');
});

test('watcher: cross-directory rename emits rename and no delete for the old path', async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'dirA'));
  fs.mkdirSync(path.join(root, 'dirB'));
  fs.writeFileSync(path.join(root, 'dirA', 'a.txt'), 'payload');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  manual.watcher.start();
  try {
    const sourceDir = path.join(root, 'dirA');
    const destinationDir = path.join(root, 'dirB');
    const readyDeadline = Date.now() + 2000;
    while ((!manual.callbacks.has(sourceDir.replace(/\\/g, '/'))
      || !manual.callbacks.has(destinationDir.replace(/\\/g, '/'))) && Date.now() < readyDeadline) await sleep(5);
    assert.equal(manual.callbacks.has(sourceDir.replace(/\\/g, '/')), true, 'source directory watcher attached');
    assert.equal(manual.callbacks.has(destinationDir.replace(/\\/g, '/')), true, 'destination directory watcher attached');

    fs.renameSync(path.join(sourceDir, 'a.txt'), path.join(destinationDir, 'a.txt'));
    // Deterministically deliver arrival before removal, the ordering that
    // previously emitted create+delete when the native watcher was delayed.
    manual.notify(destinationDir, 'a.txt');
    manual.notify(sourceDir, 'a.txt');
    const deadline = Date.now() + 2000;
    while (!events.some((event) => event.kind === 'rename') && Date.now() < deadline) await sleep(10);

    const renames = events.filter((e) => e.kind === 'rename');
    const deletes = events.filter((e) => e.kind === 'delete');
    assert.equal(renames.length, 1, `expected one rename, got ${JSON.stringify(events)}`);
    assert.equal(renames[0].fromPath.replace(/\\/g, '/'), `${root}/dirA/a.txt`);
    assert.equal(renames[0].path.replace(/\\/g, '/'), `${root}/dirB/a.txt`);
    assert.deepEqual(deletes, [], `spurious delete: ${JSON.stringify(deletes)}`);
  } finally {
    manual.watcher.stop();
    rmrf(root);
  }
});

test('watcher: cross-directory rename still pairs when the second notification is delayed beyond 1000ms', async (t) => {
  const root = tmpRoot();
  const sourceDir = path.join(root, 'dirA');
  const destinationDir = path.join(root, 'dirB');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(destinationDir);
  const source = path.join(sourceDir, 'delayed.txt');
  const target = path.join(destinationDir, 'delayed.txt');
  fs.writeFileSync(source, 'payload');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); });
  manual.watcher.start();

  const readyDeadline = Date.now() + 2000;
  while ((!manual.callbacks.has(sourceDir.replace(/\\/g, '/'))
    || !manual.callbacks.has(destinationDir.replace(/\\/g, '/')))  && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(sourceDir.replace(/\\/g, '/')), true, 'source directory watcher attached');
  assert.equal(manual.callbacks.has(destinationDir.replace(/\\/g, '/')), true, 'destination directory watcher attached');

  fs.renameSync(source, target);
  manual.notify(destinationDir, 'delayed.txt');
  await sleep(1100); // exceeds the previous 1000ms arrival-hold window
  manual.notify(sourceDir, 'delayed.txt');

  const deadline = Date.now() + 3000;
  while (!events.some((event) => event.kind === 'rename') && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['rename']);
  assert.equal(events[0].fromPath.replace(/\\/g, '/'), source.replace(/\\/g, '/'));
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('watcher: stop/start resets file-event deduplication for the new session', async (t) => {
  const root = tmpRoot();
  const file = path.join(root, 'stable.txt');
  fs.writeFileSync(file, 'same payload');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); });

  const waitForRoot = async () => {
    const deadline = Date.now() + 2000;
    while (!manual.callbacks.has(root) && Date.now() < deadline) await sleep(5);
    assert.equal(manual.callbacks.has(root), true, 'root watcher attached');
  };
  const waitForEvents = async (count) => {
    const deadline = Date.now() + 2000;
    while (events.length < count && Date.now() < deadline) await sleep(5);
  };

  manual.watcher.start();
  await waitForRoot();
  manual.notify(root, 'stable.txt');
  await waitForEvents(1);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'change');

  manual.watcher.stop();
  manual.watcher.start();
  await waitForRoot();
  manual.notify(root, 'stable.txt');
  await waitForEvents(2);

  assert.equal(events.length, 2, 'the new session must not inherit the previous session deduplication window');
  assert.deepEqual(events.map((event) => event.kind), ['change', 'change']);
});

test('watcher: stop/start discards pending rename halves from the previous session', async (t) => {
  const root = tmpRoot();
  const sourceDir = path.join(root, 'dirA');
  const destinationDir = path.join(root, 'dirB');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(destinationDir);
  fs.writeFileSync(path.join(sourceDir, 'reused.txt'), 'old');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); });

  const waitForDirectories = async () => {
    const deadline = Date.now() + 2000;
    while ((!manual.callbacks.has(sourceDir.replace(/\\/g, '/'))
      || !manual.callbacks.has(destinationDir.replace(/\\/g, '/'))) && Date.now() < deadline) await sleep(5);
    assert.equal(manual.callbacks.has(sourceDir.replace(/\\/g, '/')), true, 'source directory watcher attached');
    assert.equal(manual.callbacks.has(destinationDir.replace(/\\/g, '/')), true, 'destination directory watcher attached');
  };

  manual.watcher.start();
  await waitForDirectories();
  fs.unlinkSync(path.join(sourceDir, 'reused.txt'));
  manual.notify(sourceDir, 'reused.txt');
  await sleep(80); // let the removal enter the pending-pair window
  manual.watcher.stop();

  manual.watcher.start();
  await waitForDirectories();
  fs.writeFileSync(path.join(destinationDir, 'reused.txt'), 'new');
  manual.notify(destinationDir, 'reused.txt');

  // A loaded parallel suite can starve the debounce/scan timers past 2s;
  // the exact ['create'] assertion below is the contract, the ceiling is not.
  const deadline = Date.now() + 5000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), path.join(destinationDir, 'reused.txt').replace(/\\/g, '/'));
});

test('watcher: arquivo movido de fora para a raiz chega como create sem exigir rename pareado', async (t) => {
  const root = tmpRoot();
  const source = externalFile(root, 'root.txt');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();
  await manual.waitForRootScan();

  const target = path.join(root, 'root.txt');
  fs.renameSync(source, target);
  manual.notify(root, 'root.txt');
  // QA5 hardening (P2 Bastion): wait for the create EVENT, not a fixed 60ms.
  // The watcher debounces 15ms then classifies async (stat+placeholder);
  // under suite load that chain outlasts 60ms and the assert read the
  // racing instant (observed ['change'] once). Poll on the event with a
  // named ceiling; the exact ['create'] assert below is unchanged.
  {
    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) await sleep(10);
    await sleep(20);
  }

  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
  assert.equal(events[0].fromPath, undefined, 'chegada externa não deve inventar origem dentro da SyncRoot');
});

test('watcher: arquivo movido para a raiz durante o scan inicial ainda e create, nao change', async (t) => {
  const root = tmpRoot();
  const source = externalFile(root, 'during-scan.txt');
  const { events, onEvent } = collect();
  let releaseRootScan;
  const rootScanGate = new Promise((resolve) => { releaseRootScan = resolve; });
  const readdir = async (dir, ...rest) => {
    if (String(dir).replace(/\\/g, '/') === root) await rootScanGate;
    return fs.promises.readdir(dir, ...rest);
  };
  // debounceMs 200 keeps the raw event pending while the initial scan seeds,
  // reproducing the scan-win ordering deterministically.
  const manual = createManualWatcher(root, onEvent, { debounceMs: 200, readdir });
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();

  const readyDeadline = Date.now() + 2000;
  while (!manual.callbacks.has(root) && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(root), true, 'root watcher attached');

  const target = path.join(root, 'during-scan.txt');
  fs.renameSync(source, target);
  manual.notify(root, 'during-scan.txt');
  releaseRootScan();

  const deadline = Date.now() + 5000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('watcher: pre-existing nested file event in recursive mode is change, not create', async (t) => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
  const stable = path.join(root, 'nested', 'stable.txt');
  fs.writeFileSync(stable, 'same payload');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent, { recursive: true });
  t.after(() => { manual.watcher.stop(); rmrf(root); });
  manual.watcher.start();

  const readyDeadline = Date.now() + 2000;
  while (!manual.callbacks.has(root) && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(root), true, 'recursive root watcher attached');

  manual.notify(root, 'nested/stable.txt');
  const deadline = Date.now() + 5000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['change']);
  assert.equal(events[0].path.replace(/\\/g, '/'), stable.replace(/\\/g, '/'));
});

test('watcher: pre-existing file in subfolder keeps change when raw event precedes the scan seed', async (t) => {
  const root = tmpRoot();
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'stable.txt'), 'same payload');
  const { events, onEvent } = collect();
  let releaseSubScan;
  const subScanGate = new Promise((resolve) => { releaseSubScan = resolve; });
  const readdir = async (dir, ...rest) => {
    if (String(dir).replace(/\\/g, '/') === sub) await subScanGate;
    return fs.promises.readdir(dir, ...rest);
  };
  const manual = createManualWatcher(root, onEvent, { debounceMs: 200, readdir });
  t.after(() => { manual.watcher.stop(); rmrf(root); });
  manual.watcher.start();

  const readyDeadline = Date.now() + 2000;
  while (!manual.callbacks.has(sub.replace(/\\/g, '/')) && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(sub.replace(/\\/g, '/')), true, 'subfolder watcher attached');

  manual.notify(sub, 'stable.txt');
  releaseSubScan();
  const deadline = Date.now() + 5000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['change']);
});

test('watcher: file moved into subfolder after bootstrap is create even when raw event arrives late', async (t) => {
  const root = tmpRoot();
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  const source = externalFile(root, 'late.txt');
  const { events, onEvent } = collect();
  let releaseSubScan;
  const subScanGate = new Promise((resolve) => { releaseSubScan = resolve; });
  const readdir = async (dir, ...rest) => {
    if (String(dir).replace(/\\/g, '/') === sub) await subScanGate;
    return fs.promises.readdir(dir, ...rest);
  };
  const manual = createManualWatcher(root, onEvent, { debounceMs: 40, readdir });
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();

  const readyDeadline = Date.now() + 2000;
  while (!manual.callbacks.has(sub.replace(/\\/g, '/')) && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(sub.replace(/\\/g, '/')), true, 'subfolder watcher attached');

  // The file arrives after the baseline snapshot but before the live scan of
  // the subfolder lists it: the scan must not seed it as a known file.
  const target = path.join(sub, 'late.txt');
  fs.renameSync(source, target);
  releaseSubScan();
  await sleep(60);
  manual.notify(sub, 'late.txt');

  const deadline = Date.now() + 5000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('watcher: arquivo movido de fora para subpasta observada chega como create', async (t) => {
  const root = tmpRoot();
  const destinationDir = path.join(root, 'Documentos');
  fs.mkdirSync(destinationDir);
  const source = externalFile(root, 'subfolder.txt');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();
  const readyDeadline = Date.now() + 2000;
  while (!manual.callbacks.has(destinationDir.replace(/\\/g, '/')) && Date.now() < readyDeadline) await sleep(5);
  assert.equal(manual.callbacks.has(destinationDir.replace(/\\/g, '/')), true, 'destination directory watcher attached');

  const target = path.join(destinationDir, 'subfolder.txt');
  fs.renameSync(source, target);
  manual.notify(destinationDir, 'subfolder.txt');
  // Poll for the event instead of a fixed sleep: under a loaded parallel
  // suite the debounce + stat pass can outlast any fixed 60ms budget.
  {
    const deadline = Date.now() + 2000;
    while (events.length === 0 && Date.now() < deadline) await sleep(10);
    await sleep(20);
  }

  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('watcher: mover uma árvore externa descobre arquivos aninhados como creates', async (t) => {
  const root = tmpRoot();
  const sourceDir = path.join(path.dirname(root), `${path.basename(root)}-outside-tree`);
  fs.mkdirSync(path.join(sourceDir, 'nested', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'top.txt'), 'top');
  fs.writeFileSync(path.join(sourceDir, 'nested', 'deeper', 'inside.txt'), 'inside');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(sourceDir); });
  manual.watcher.start();
  await manual.waitForRootScan();

  const targetDir = path.join(root, 'Imported');
  fs.renameSync(sourceDir, targetDir);
  manual.notify(root, 'Imported');
  // Poll until both nested files have been discovered instead of a fixed 80ms:
  // a parallel suite can delay the watcher's recursive walk past that budget.
  // ponytail: 2000ms estourou no CI (2044ms) em runner lento; 5000ms cobrem a
  // janela sem mascarar perda de evento — a asserção continua exigindo os 2
  // creates. Upgrade: aguardar o sinal de fim do walk em vez de poll.
  {
    const deadline = Date.now() + 5000;
    const found = () => events.filter((event) => event.kind === 'create').length >= 2;
    while (!found() && Date.now() < deadline) await sleep(10);
    await sleep(20);
  }

  const created = events.filter((event) => event.kind === 'create').map((event) => event.path.replace(/\\/g, '/'));
  assert.deepEqual(created.sort(), [
    path.join(targetDir, 'nested', 'deeper', 'inside.txt'),
    path.join(targetDir, 'top.txt'),
  ].map((p) => p.replace(/\\/g, '/')).sort());
});

test('watcher: notificações repetidas e anteriores à conclusão do move ainda emitem um create', async (t) => {
  const root = tmpRoot();
  const source = externalFile(root, 'ordered.txt');
  const { events, onEvent } = collect();
  const manual = createManualWatcher(root, onEvent);
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();
  await manual.waitForRootScan();

  // Simula notification-before-rename seguida por outra notificação (com tipo
  // diferente) depois que o arquivo já está visível no destino.
  manual.notify(root, 'ordered.txt', 'rename');
  const target = path.join(root, 'ordered.txt');
  fs.renameSync(source, target);
  manual.notify(root, 'ordered.txt', 'change');
  // Poll the observable event list instead of a fixed sleep: under a loaded
  // parallel suite a 60ms wait is not guaranteed to outlast debounce + retry.
  const deadline = Date.now() + 2000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  await sleep(15);

  assert.deepEqual(events.map((event) => event.kind), ['create']);
  assert.equal(events[0].path.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('integração: create do watcher encaminhado à bridge dispara upload do caminho movido', async (t) => {
  const root = tmpRoot();
  const source = externalFile(root, 'uploaded.txt', 'payload');
  const uploaded = [];
  const uploads = {
    async uploadFile(filePath) { uploaded.push(filePath); return { fileId: 'f', encSize: 1, size: 7 }; },
    async deleteFile() {},
    async renameFile() {},
  };
  const bridge = makeBridge(uploads, { async setInSyncState() {} });
  const handled = [];
  const { onEvent } = collect();
  const manual = createManualWatcher(root, (event) => {
    onEvent(event);
    handled.push(bridge.handle(event));
  }, { now: () => 1000 });
  t.after(() => { manual.watcher.stop(); rmrf(root); rmrf(source); });
  manual.watcher.start();

  const target = path.join(root, 'uploaded.txt');
  fs.renameSync(source, target);
  manual.notify(root, 'uploaded.txt');
  // Poll for the dispatched event instead of a fixed 60ms: under load the
  // debounce + async classify chain outlasts that budget and the bridge is
  // never invoked before the assertion reads the upload list.
  // ponytail: 5s ceiling is a generous bound, not a contract; upgrade path is
  // to inject fake timers/clock if the suite ever gets slower than this.
  const handledDeadline = Date.now() + 5000;
  while (handled.length === 0 && Date.now() < handledDeadline) await sleep(10);
  await Promise.all(handled);

  assert.deepEqual(uploaded, [target.replace(/\\/g, '/')]);
  assert.equal(path.relative(root, uploaded[0].replace(/\\/g, path.sep)).replace(/\\/g, '/'), 'uploaded.txt');
});

// ---- SyncRootWatcher: bulk tree creation -------------------------------

test('watcher: a directory created with files inside is attached immediately and its files emitted', async () => {
  const root = tmpRoot();
  const { events, onEvent } = collect();
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, now: () => Date.now(), isPlaceholder: async () => false });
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
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, maxDepth: 1, recursive: false, now: () => Date.now(), isPlaceholder: async () => false });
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
  const watcher = new SyncRootWatcher({ syncRootPath: root, onEvent, debounceMs: 20, now: () => Date.now(), isPlaceholder: async () => false });
  watcher.start();
  try {
    const p = path.join(root, 'solo.txt');
    fs.writeFileSync(p, 'x');
    await sleep(400);
    fs.unlinkSync(p);
    const deadline = Date.now() + 4500;
    while ((!events.some((event) => event.kind === 'create')
      || !events.some((event) => event.kind === 'delete')) && Date.now() < deadline) await sleep(10);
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
  // The one-time startup baseline snapshot reads only the root; placeholder
  // subfolders must never be traversed synchronously.
  assert.deepEqual(readdirCalls, [root]);
});

test('watcher recursivo: nova árvore aninhada escaneia em async e deduplica eventos dos filhos', async (t) => {
  const root = tmpRoot();
  const source = path.join(path.dirname(root), `${path.basename(root)}-outside-recursive`);
  fs.mkdirSync(path.join(source, 'nested', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(source, 'root.txt'), 'root');
  fs.writeFileSync(path.join(source, 'nested', 'deeper', 'inside.txt'), 'payload');
  const watchCallbacks = new Map();
  const events = [];
  let asyncReads = 0;
  let syncReads = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    recursive: true,
    debounceMs: 10,
    dedupWindowMs: 1000,
    onEvent: (event) => events.push(event),
    isPlaceholder: async () => false,
    fsOps: {
      watch(dir, _opts, callback) {
        watchCallbacks.set(dir.replace(/\\/g, '/'), callback);
        return { close() { watchCallbacks.delete(dir.replace(/\\/g, '/')); } };
      },
      readdirSync() { syncReads++; throw new Error('sync traversal forbidden'); },
      statSync() { throw new Error('sync stat forbidden'); },
      async readdir(dir, opts) { asyncReads++; return fs.promises.readdir(dir, opts); },
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(source); });
  watcher.start();
  // The one-time startup baseline snapshot may read the root; recursive
  // discovery itself must stay async.
  syncReads = 0;
  fs.renameSync(source, path.join(root, 'Imported'));
  watchCallbacks.get(root.replace(/\\/g, '/'))('rename', 'Imported');
  // Poll for the scan to emit both creates instead of a fixed sleep: under a
  // loaded parallel suite the recursive async walk can outlast 100ms.
  // ponytail: 2000ms estourou no CI em runner lento; 5000ms cobrem a janela
  // sem mascarar perda de evento (a asserção continua exigindo 2 creates e
  // asyncReads >= 3). Upgrade: aguardar o fim do walk em vez de poll.
  {
    // ponytail: 5s ceiling is a generous bound, not a contract; the walk is
    // deterministic once it runs, so this only tolerates CI slowness.
    const deadline = Date.now() + 5000;
    const found = () => events.filter((event) => event.kind === 'create').length >= 2;
    while (!found() && Date.now() < deadline) await sleep(10);
  }
  // Simulate descendant notifications arriving after the directory scan.
  watchCallbacks.get(root.replace(/\\/g, '/'))('rename', 'Imported/root.txt');
  watchCallbacks.get(root.replace(/\\/g, '/'))('rename', 'Imported/nested/deeper/inside.txt');
  await sleep(150);

  assert.deepEqual(events.map((event) => event.kind), ['create', 'create']);
  assert.deepEqual(events.map((event) => path.relative(root, event.path).replace(/\\/g, '/')).sort(), [
    'Imported/nested/deeper/inside.txt',
    'Imported/root.txt',
  ]);
  assert.ok(asyncReads >= 3, `expected async tree reads, got ${asyncReads}`);
  assert.equal(syncReads, 0, 'recursive directory discovery must not use sync filesystem calls');
});

test('watcher without placeholder probe fails closed and retries instead of emitting ordinary creates', async (t) => {
  const root = tmpRoot();
  const callbacks = new Map();
  const events = [];
  let reads = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    recursive: true,
    debounceMs: 5,
    placeholderRetryMs: 10,
    onEvent: (event) => events.push(event),
    fsOps: {
      watch(dir, _opts, callback) {
        callbacks.set(dir.replace(/\\/g, '/'), callback);
        return { close() { callbacks.delete(dir.replace(/\\/g, '/')); } };
      },
      readdirSync() { throw new Error('async scan required'); },
      statSync() { throw new Error('async stat required'); },
      async readdir(dir, opts) { reads++; return fs.promises.readdir(dir, opts); },
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); });
  watcher.start();
  fs.writeFileSync(path.join(root, 'unprobed.txt'), 'local');
  callbacks.get(root.replace(/\\/g, '/'))('rename', 'unprobed.txt');

  const deadline = Date.now() + 1000;
  while (reads < 2 && Date.now() < deadline) await sleep(5);
  assert.ok(reads >= 2, 'unknown placeholder status should reschedule a scan');
  assert.deepEqual(events, [], 'absence of a probe is unknown, not confirmed ordinary local');
});

test('watcher recursivo: probe placeholder indisponível adia e repete scan sem emitir create prematuro', async (t) => {
  const root = tmpRoot();
  const source = path.join(path.dirname(root), `${path.basename(root)}-outside-probe-retry`);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'maybe-placeholder.bin'), 'payload');
  const callbacks = new Map();
  const events = [];
  let probes = 0;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    recursive: true,
    debounceMs: 5,
    placeholderRetryMs: 10,
    onEvent: (event) => events.push(event),
    isPlaceholder: async () => {
      probes++;
      return probes === 1 ? null : false;
    },
    fsOps: {
      watch(dir, _opts, callback) {
        callbacks.set(dir.replace(/\\/g, '/'), callback);
        return { close() { callbacks.delete(dir.replace(/\\/g, '/')); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(() => { watcher.stop(); rmrf(root); rmrf(source); });
  watcher.start();
  const targetDir = path.join(root, 'Imported');
  fs.renameSync(source, targetDir);
  callbacks.get(root.replace(/\\/g, '/'))('rename', 'Imported');

  const deadline = Date.now() + 1000;
  while (events.length === 0 && Date.now() < deadline) await sleep(10);
  assert.equal(probes >= 2, true, 'failed probe must be retried');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'create');
  assert.equal(path.basename(events[0].path), 'maybe-placeholder.bin');
});
