'use strict';

/**
 * CfApi Phase 3 — lifecycle wiring with fakes.
 * Proves watcher events reach the uploads bridge with state transitions, that
 * the retry timer replays dirty paths, and that stop() leaves no timer behind.
 * Runs on a real temp directory (fs.watch is the unit under test) but never
 * touches network, the sidecar, or a real SyncRoot.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CfApiLifecycle } = require('../src/cfapi/lifecycle');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cfapi-life-'));
}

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

function makeLifecycle(root, fakes, extra = {}) {
  return new CfApiLifecycle({
    syncRootPath: root,
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 0, size: 0 }), exists: () => true },
    uploads: fakes.uploads,
    placeholders: fakes.placeholders,
    log: () => {},
    // This lifecycle harness models ordinary local files; production CFAPI
    // runtime injects the sidecar probe, and dedicated tests cover omitted probes.
    isPlaceholder: async () => false,
    maxDepth: 4,
    debounceMs: 20,
    retryIntervalMs: 50,
    ...extra,
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

/**
 * Waits the window for a forbidden state. Returns true only if it appeared.
 * Used after the positive predicate: proves a duplicate did NOT land, instead
 * of assuming a fixed sleep outlasted the watcher's debounce under load.
 */
async function waitForForbidden(predicate, windowMs) {
  return waitFor(predicate, windowMs);
}

test('lifecycle: a confirmed ordinary local create uploads without CFAPI placeholder state writes', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  const life = makeLifecycle(root, fakes);
  life.start();
  try {
    fs.writeFileSync(path.join(root, 'novo.txt'), 'abc');
    assert.ok(await waitFor(() => fakes.calls.upload.length === 1), 'upload was not called');

    const rel = fakes.calls.upload[0].replace(/\\/g, '/');
    assert.ok(rel.endsWith('/novo.txt'), `unexpected upload path: ${rel}`);
    const states = fakes.calls.inSync.filter(([p]) => p.replace(/\\/g, '/').endsWith('/novo.txt'));
    assert.deepEqual(states, [], 'ordinary local file has no placeholder state to update');
    assert.equal(life.status().pendingOps, 0);
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('confirmed CFAPI placeholder still receives NOT_IN_SYNC and IN_SYNC state transitions', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  const life = makeLifecycle(root, fakes);
  life.start();
  try {
    const target = path.join(root, 'placeholder.txt').replace(/\\/g, '/');
    const complete = await life.handleSidecarEvent({ event: 'fileClosed', path: target, modified: true });
    assert.equal(complete, undefined);
    assert.deepEqual(fakes.calls.inSync.map(([, state]) => state), [2, 1]);
    assert.deepEqual(fakes.calls.upload, [target]);
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delete after local removal skips placeholder metadata handles and retries the remote DELETE', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  let placeholderWrites = 0;
  const placeholders = {
    async setInSyncState() {
      placeholderWrites++;
      throw new Error('open metadata handle: file not found');
    },
  };
  const life = makeLifecycle(root, fakes, { placeholders, retryIntervalMs: 60_000 });
  const target = path.join(root, 'removed-folder', 'track.mp3').replace(/\\/g, '/');
  fakes.fail.remove.add(target);
  life.start();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'local data');
    fs.rmSync(path.dirname(target), { recursive: true, force: true });

    await life.handleSidecarEvent({ event: 'deleteCompleted', path: target });
    assert.equal(placeholderWrites, 0, 'delete must not open a metadata handle for an already removed path');
    assert.equal(fakes.calls.remove.length, 0, 'first remote delete is configured to fail');
    assert.equal(life.status().pendingOps, 1, 'failed remote delete must remain pending');

    fakes.fail.remove.delete(target);
    assert.equal(await life.retryPendingPath(target), true, 'retry should replay the delete and recover');
    assert.deepEqual(fakes.calls.remove, [target]);
    assert.equal(placeholderWrites, 0, 'retry must also skip placeholder state writes');
    assert.equal(life.status().pendingOps, 0);
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle reports a conditional PUT version conflict without scheduling an unsafe retry', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  const uploaded = [];
  fakes.uploads.uploadFile = async (filePath, conditions) => {
    uploaded.push({ filePath, conditions });
    throw Object.assign(new Error('412 version changed'), { code: 'EINDEXVERSIONCONFLICT' });
  };
  const life = makeLifecycle(root, fakes, { retryIntervalMs: 40 });
  life.start();
  try {
    const target = path.join(root, 'cas.txt').replace(/\\/g, '/');
    const result = await life.handlePeriodicEvent({
      kind: 'create', path: target, isPlaceholder: false, expectedIndexVersion: null, at: Date.now(),
    });
    assert.equal(result, false);
    assert.deepEqual(uploaded, [{ filePath: target, conditions: { expectedIndexVersion: null } }]);
    assert.equal(life.hasPendingPath(target), false, 'CAS conflict must not be retried with the stale expected version');
    assert.equal(life.consumeIndexVersionConflict(target), true);
    assert.equal(life.consumeIndexVersionConflict(target), false, 'conflict outcome is consumed once');
    await sleep(90);
    assert.equal(uploaded.length, 1, 'retry timer must not replay the conflicting PUT');
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('confirmed ordinary local files skip CfSetInSyncState before and after upload, including retry', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  let writes = 0;
  const placeholders = { async setInSyncState() { writes++; throw new Error('ordinary local file has no CFAPI placeholder handle'); } };
  const life = makeLifecycle(root, fakes, { placeholders, retryIntervalMs: 100 });
  const target = path.join(root, 'ordinary.txt').replace(/\\/g, '/');
  fakes.fail.upload.add(target);
  life.start();
  try {
    fs.writeFileSync(target, 'local only');
    const failed = await life.handlePeriodicEvent({ kind: 'create', path: target, isPlaceholder: false, at: Date.now() });
    assert.equal(failed, false);
    assert.equal(writes, 0, 'no NOT_IN_SYNC call for a confirmed ordinary file');
    fakes.fail.upload.delete(target);
    assert.ok(await waitFor(() => life.status().pendingOps === 0), 'ordinary-file retry did not recover');
    assert.equal(writes, 0, 'retry must preserve ordinary-file provenance and skip state writes');
    assert.ok(fakes.calls.upload.some((p) => p.replace(/\\/g, '/') === target));
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: a failed upload stays dirty and the retry timer recovers it', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  const life = makeLifecycle(root, fakes);
  life.start();
  try {
    const target = path.join(root, 'instavel.txt').replace(/\\/g, '/');
    fakes.fail.upload.add(target);
    fs.writeFileSync(target, 'x');
    assert.ok(await waitFor(() => fakes.fail.upload.size === 1 && life.status().pendingOps === 1),
      `expected one dirty path, got ${JSON.stringify(life.status())}`);

    fakes.fail.upload.delete(target);
    assert.ok(await waitFor(() => life.status().pendingOps === 0), 'retry never recovered the path');
    assert.ok(fakes.calls.upload.filter((p) => p.endsWith('instavel.txt')).length >= 1,
      'recovered upload never reached the bridge');
    assert.equal(life.status().lastRetry !== null, true, 'lastRetry should be set after a retry pass');
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: idle dirty path does not block periodic scan, and that same path is not duplicated', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  const life = makeLifecycle(root, fakes);
  const target = path.join(root, 'dirty.txt').replace(/\\/g, '/');
  fakes.fail.upload.add(target);
  life.start();
  try {
    fs.writeFileSync(target, 'bad');
    assert.ok(await waitFor(() => life.status().pendingOps === 1));
    assert.equal(life.hasInFlightWork(), false, 'idle dirty state is not active work');
    let scans = 0;
    const scan = await life.runExclusiveScan(async () => { scans++; return ['other.txt']; });
    assert.deepEqual(scan, { acquired: true, value: ['other.txt'] });
    assert.equal(scans, 1);
    const duplicate = await life.handlePeriodicEvent({ kind: 'create', path: target, at: Date.now() });
    assert.equal(duplicate, false, 'do not dispatch the already-dirty path again');
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: status reports running and the watcher count', async () => {
  const root = tmpRoot();
  const life = makeLifecycle(root, makeFakes());
  assert.equal(life.status().running, false);
  assert.equal(life.status().watching, 0);
  life.start();
  try {
    assert.equal(life.status().running, true);
    assert.ok(life.status().watching >= 1, 'the root directory must be watched');
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: stop() drains in-flight work and clears the retry timer', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  let resolveSlow;
  const slowGate = new Promise((resolve) => { resolveSlow = resolve; });
  let uploadStarted = false;
  const uploads = {
    async uploadFile(p) {
      uploadStarted = true;
      await slowGate;
      fakes.calls.upload.push(p);
      return { fileId: 'x', encSize: 1, size: 1 };
    },
    deleteFile: fakes.uploads.deleteFile,
    renameFile: fakes.uploads.renameFile,
  };
  const life = makeLifecycle(root, fakes, { uploads });
  life.start();

  try {
    fs.writeFileSync(path.join(root, 'lento.txt'), 'x');
    assert.ok(await waitFor(() => uploadStarted), 'watcher never entered the in-flight upload');

    const stopping = life.stop();
    resolveSlow();
    await stopping;

    assert.equal(life.status().running, false);
    assert.equal(life.status().watching, 0, 'every watcher must be closed');
    assert.equal(fakes.calls.upload.length, 1, 'the in-flight upload had to finish before stop resolved');

    const retriesAfterStop = life.status().lastRetry;
    await sleep(120);
    assert.equal(life.status().lastRetry, retriesAfterStop, 'retry timer still firing after stop');
  } finally {
    // Also release the fake upload and stop the watcher if an assertion times out.
    resolveSlow();
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: double start does not duplicate the watcher or the timer', async () => {
  const root = tmpRoot();
  const life = makeLifecycle(root, makeFakes());
  life.start();
  const watching = life.status().watching;
  life.start();
  try {
    assert.equal(life.status().watching, watching, 'second start added watchers');
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle: handleSidecarEvent processa fileClosed/renameCompleted/deleteCompleted sem duplicar com watcher', async () => {
  const root = tmpRoot();
  const fakes = makeFakes();
  let clock = 1000;
  let mtime = 100;
  const life = makeLifecycle(root, fakes, {
    now: () => clock,
    fs: {
      stat: () => ({ isDirectory: () => false, mtimeMs: mtime, size: 12 }),
      exists: () => true,
    },
  });
  life.start();
  try {
    fs.writeFileSync(path.join(root, 'doc.txt'), 'v1');
    // Sidecar fileClosed fires first; watcher event right after within dedup window must not duplicate.
    await life.handleSidecarEvent({ event: 'fileClosed', path: 'doc.txt', modified: true });
    clock += 120;
    // Settle long enough for a duplicating watcher event to land, then assert we
    // still got exactly one upload. Poll the observable instead of a fixed sleep.
    await waitFor(() => fakes.calls.upload.length >= 1);
    await sleep(120);
    assert.equal(fakes.calls.upload.length, 1, 'fileClosed + watcher nao deve disparar upload duplicado');

    // Unmodified fileClosed must be ignored.
    clock += 1000;
    await life.handleSidecarEvent({ event: 'fileClosed', path: 'doc.txt', modified: false });
    assert.equal(fakes.calls.upload.length, 1);

    // Rename completed from sidecar must execute once and avoid spurious delete.
    clock += 1000;
    fs.renameSync(path.join(root, 'doc.txt'), path.join(root, 'doc-renamed.txt'));
    await life.handleSidecarEvent({ event: 'renameCompleted', fromPath: 'doc.txt', path: 'doc-renamed.txt' });
    await waitFor(() => fakes.calls.rename.length >= 1);
    await sleep(120);
    assert.equal(fakes.calls.rename.length, 1);
    assert.equal(fakes.calls.remove.length, 0);

    // Delete completed from sidecar must execute once.
    clock += 1000;
    fs.rmSync(path.join(root, 'doc-renamed.txt'));
    await life.handleSidecarEvent({ event: 'deleteCompleted', path: 'doc-renamed.txt' });
    await waitFor(() => fakes.calls.remove.length >= 1);
    await sleep(120);
    assert.equal(fakes.calls.remove.length, 1);

    // Reverse order: watcher fires first, then sidecar fileClosed arrives with same mtime -> deduped;
    // when mtime advances, sidecar fileClosed uploads again.
    clock += 1000;
    mtime = 200;
    fs.writeFileSync(path.join(root, 'editado.txt'), 'a');
    assert.ok(await waitFor(() => fakes.calls.upload.some((p) => p.endsWith('editado.txt'))));
    const countAfterWatcher = fakes.calls.upload.length;
    clock += 100;
    await life.handleSidecarEvent({ event: 'fileClosed', path: 'editado.txt', modified: true });
    assert.equal(fakes.calls.upload.length, countAfterWatcher);

    mtime = 300;
    clock += 50;
    await life.handleSidecarEvent({ event: 'fileClosed', path: 'editado.txt', modified: true });
    assert.equal(fakes.calls.upload.length, countAfterWatcher + 1);
  } finally {
    await life.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
