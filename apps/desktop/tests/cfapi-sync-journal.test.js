'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SyncJournalStore } = require('../src/cfapi/sync-journal');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-journal-'));
}

test('SyncJournalStore persists entries and metadata atomically', () => {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'sync-journal.json');
  const store = new SyncJournalStore(filePath);

  store.setJournalMeta('journal-123', 42);
  store.upsert({
    path: 'docs/readme.txt',
    type: 'file',
    remoteFileId: 'rem-1',
    size: 1024,
    remoteMtimeMs: 1000,
    localFileId: 'loc-1',
    lastUsn: 42,
    localMtimeMs: 1005,
    pinState: 'pinned',
    hydrated: true,
    inSync: true,
    lastError: null,
    conflictOrigin: null,
  });
  store.save();

  const reloaded = new SyncJournalStore(filePath);
  assert.equal(reloaded.journalId, 'journal-123');
  assert.equal(reloaded.lastUsn, 42);
  const entry = reloaded.get('docs/readme.txt');
  assert.ok(entry);
  assert.equal(entry.remoteFileId, 'rem-1');
  assert.equal(entry.pinState, 'pinned');
  assert.equal(entry.hydrated, true);
  assert.equal(reloaded.findByLocalFileId('loc-1')?.path, 'docs/readme.txt');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('SyncJournalStore supports rename and remove', () => {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'sync-journal.json');
  const store = new SyncJournalStore(filePath);

  store.upsert({
    path: 'a.txt',
    type: 'file',
    remoteFileId: 'rem-a',
    size: 10,
    remoteMtimeMs: 100,
    localFileId: 'loc-a',
    lastUsn: 1,
    localMtimeMs: 100,
    pinState: 'unspecified',
    hydrated: false,
    inSync: true,
    lastError: null,
    conflictOrigin: null,
  });
  store.rename('a.txt', 'b.txt');
  assert.equal(store.get('a.txt'), undefined);
  assert.equal(store.get('b.txt')?.path, 'b.txt');
  store.remove('b.txt');
  assert.equal(store.get('b.txt'), undefined);

  fs.rmSync(dir, { recursive: true, force: true });
});
