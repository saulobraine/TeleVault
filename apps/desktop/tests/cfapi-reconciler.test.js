'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SyncJournalStore } = require('../src/cfapi/sync-journal');
const { runBootDiscovery } = require('../src/cfapi/discovery');
const { CfApiReconciler, SuppressedPaths } = require('../src/cfapi/reconciler');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-reconciler-'));
}

test('SuppressedPaths suppresses echo within TTL and expires', () => {
  let now = 1000;
  const suppressed = new SuppressedPaths(500, () => now);
  suppressed.suppress('docs/a.txt');
  assert.equal(suppressed.isSuppressed('docs\\a.txt'), true);
  now = 1600;
  assert.equal(suppressed.isSuppressed('docs/a.txt'), false);
});

test('CfApiReconciler handles remote add, modify (clean vs dirty), rename, and delete', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  const suppressed = new SuppressedPaths(5000);
  const calls = [];

  const placeholderOps = {
    createPlaceholder: async (relPath, entry) => { calls.push(['create', relPath, entry.id]); },
    updatePlaceholder: async (relPath, opts) => { calls.push(['update', relPath, opts.dehydrate]); },
    deletePlaceholder: async (relPath) => { calls.push(['delete', relPath]); },
    renamePlaceholder: async (fromPath, toPath) => { calls.push(['rename', fromPath, toPath]); },
    copyToConflict: async (relPath, conflictPath) => { calls.push(['conflict', relPath, conflictPath]); },
  };

  const reconciler = new CfApiReconciler({
    journal,
    placeholderOps,
    suppressedPaths: suppressed,
  });

  // 1. Remote add
  await reconciler.reconcile([
    { path: 'a.txt', type: 'file', id: 'id-a', size: 10, mtimeMs: 100 },
  ]);
  assert.deepEqual(calls[0], ['create', 'a.txt', 'id-a']);
  assert.equal(suppressed.isSuppressed('a.txt'), true);

  // 2. Remote modify when clean -> updatePlaceholder with dehydrate=true
  await reconciler.reconcile([
    { path: 'a.txt', type: 'file', id: 'id-a', size: 20, mtimeMs: 200 },
  ]);
  assert.deepEqual(calls[1], ['update', 'a.txt', true]);

  // 3. Remote modify when dirty -> conflictCopyPath
  const dirtyEntry = journal.get('a.txt');
  journal.upsert({ ...dirtyEntry, inSync: false });
  await reconciler.reconcile([
    { path: 'a.txt', type: 'file', id: 'id-a', size: 30, mtimeMs: 300 },
  ]);
  assert.equal(calls[2][0], 'conflict');

  // 4. Remote rename (same id, different path)
  journal.upsert({ ...journal.get('a.txt'), inSync: true });
  await reconciler.reconcile([
    { path: 'b.txt', type: 'file', id: 'id-a', size: 30, mtimeMs: 300 },
  ]);
  assert.deepEqual(calls[4], ['rename', 'a.txt', 'b.txt']);

  // 5. Remote delete when not-in-sync -> preserves local copy (no deletePlaceholder)
  journal.upsert({ ...journal.get('b.txt'), inSync: false });
  await reconciler.reconcile([]);
  assert.equal(calls.length, 5);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('runBootDiscovery detects offline create, edit, delete, and pinState changes', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  journal.upsert({
    path: 'deleted.txt',
    type: 'file',
    remoteFileId: 'r1',
    size: 5,
    remoteMtimeMs: 10,
    localFileId: 'loc-del',
    lastUsn: 1,
    localMtimeMs: 10,
    pinState: 'unspecified',
    hydrated: false,
    inSync: true,
    lastError: null,
    conflictOrigin: null,
  });

  const actions = [];
  await runBootDiscovery({
    journal,
    maxBootDeleteRatio: 1,
    remoteEntries: [
      { path: 'deleted.txt', type: 'file', id: 'r1', size: 5, mtimeMs: 10 },
      { path: 'pin-me.txt', type: 'file', id: 'r-pin', size: 12, mtimeMs: 50 },
    ],
    diskEntries: [
      { path: 'new.txt', type: 'file', size: 12, mtimeMs: 50, localFileId: 'loc-new', pinState: 'unspecified', hydrated: true },
      { path: 'pin-me.txt', type: 'file', size: 12, mtimeMs: 50, localFileId: 'r-pin', pinState: 'pinned', hydrated: false },
    ],
    onLocalCreate: async (p) => { actions.push(['create', p]); },
    onLocalEdit: async (p) => { actions.push(['edit', p]); },
    onLocalRename: async (from, to) => { actions.push(['rename', from, to]); },
    onLocalDelete: async (p) => { actions.push(['delete', p]); },
    onPinChange: async (p, pin) => { actions.push(['pin', p, pin]); },
  });

  assert.ok(actions.some((a) => a[0] === 'create' && a[1] === 'new.txt'));
  assert.ok(actions.some((a) => a[0] === 'delete' && a[1] === 'deleted.txt'));
  assert.ok(actions.some((a) => a[0] === 'pin' && a[1] === 'pin-me.txt' && a[2] === 'pinned'));

  fs.rmSync(dir, { recursive: true, force: true });
});

function journalEntry(path, type, inSync = true) {
  return {
    path, type, remoteFileId: path, size: 0, remoteMtimeMs: 1,
    localFileId: null, lastUsn: 0, localMtimeMs: 1,
    pinState: 'unspecified', hydrated: false, inSync,
    lastError: null, conflictOrigin: null,
  };
}

test('CfApiReconciler removes deleted subtrees deepest-first before parent placeholders', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  journal.upsert(journalEntry('docs', 'dir'));
  journal.upsert(journalEntry('docs/sub', 'dir'));
  journal.upsert(journalEntry('docs/sub/a.txt', 'file'));
  const calls = [];
  const reconciler = new CfApiReconciler({
    journal,
    maxDeleteRatio: 1,
    suppressedPaths: new SuppressedPaths(5000),
    placeholderOps: {
      createPlaceholder: async () => {},
      updatePlaceholder: async () => {},
      deletePlaceholder: async (relPath) => { calls.push(relPath); },
      renamePlaceholder: async () => {},
      copyToConflict: async () => {},
    },
  });

  await reconciler.reconcile([
    { path: 'keep.txt', type: 'file', id: 'keep', size: 1, mtimeMs: 1 },
  ]);
  assert.deepEqual(calls, ['docs/sub/a.txt', 'docs/sub', 'docs']);
  assert.deepEqual(journal.list().map((e) => e.path), ['keep.txt']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CfApiReconciler preserves dirty descendants and their ancestor directory placeholders', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  journal.upsert(journalEntry('docs', 'dir'));
  journal.upsert(journalEntry('docs/dirty.txt', 'file', false));
  const calls = [];
  const reconciler = new CfApiReconciler({
    journal,
    suppressedPaths: new SuppressedPaths(5000),
    placeholderOps: {
      createPlaceholder: async () => {},
      updatePlaceholder: async () => {},
      deletePlaceholder: async (relPath) => { calls.push(relPath); },
      renamePlaceholder: async () => {},
      copyToConflict: async () => {},
    },
  });

  await reconciler.reconcile([]);
  assert.deepEqual(calls, []);
  assert.deepEqual(journal.list().map((entry) => entry.path).sort(), ['docs', 'docs/dirty.txt']);
  fs.rmSync(dir, { recursive: true, force: true });
});
