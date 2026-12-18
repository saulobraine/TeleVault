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

test('SyncJournalStore persists entries and metadata atomically', async () => {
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
  await store.flush();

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

test('SyncJournalStore sweeps .tmp orphans left by a killed save on boot, keeps foreign files', async () => {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'sync-journal.json');
  const store = new SyncJournalStore(filePath);
  store.setJournalMeta('journal-keep', 7);
  store.save();
  await store.flush();

  // Orphan left when SIGKILL lands between writeFileSync(tmp) and renameSync.
  const orphan = `${filePath}.99999.1700000000000.tmp`;
  fs.writeFileSync(orphan, '{"journalId":"partial"');
  const foreign = path.join(dir, 'other.json.99999.1700000000000.tmp');
  fs.writeFileSync(foreign, 'not ours');
  const strayDir = `${filePath}.88888.1700000000000.tmp`;
  fs.mkdirSync(strayDir);

  const reloaded = new SyncJournalStore(filePath);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(foreign), true);
  assert.equal(fs.existsSync(strayDir), true);
  assert.equal(reloaded.journalId, 'journal-keep');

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
