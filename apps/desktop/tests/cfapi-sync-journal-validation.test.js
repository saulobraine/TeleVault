'use strict';
// Sync journal load validation: a corrupt entry must not survive the load —
// discovery compares size/mtime against the journal on every boot, so a
// malformed entry manufactures a phantom local edit forever. Valid sibling
// entries survive; malformed ones are dropped, never repaired by guessing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SyncJournalStore } = require('../src/cfapi/sync-journal');

function validEntry(overrides = {}) {
  return {
    path: 'a.txt',
    type: 'file',
    remoteFileId: 'rem-1',
    size: 10,
    remoteMtimeMs: 100,
    localFileId: 'loc-1',
    lastUsn: 5,
    localMtimeMs: 100,
    pinState: 'pinned',
    hydrated: true,
    inSync: true,
    lastError: null,
    conflictOrigin: null,
    ...overrides,
  };
}

function loadFrom(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-journal-validation-'));
  const filePath = path.join(dir, 'sync-journal.json');
  fs.writeFileSync(filePath, JSON.stringify({ journalId: 'j-1', lastUsn: 5, entries }));
  const store = new SyncJournalStore(filePath);
  return { dir, store };
}

test('entry com size nao numerico e descartada; irma valida sobrevive', () => {
  const { dir, store } = loadFrom({
    'a.txt': validEntry({ size: 'grande' }),
    'b.txt': validEntry({ path: 'b.txt', remoteFileId: 'rem-2' }),
  });
  assert.equal(store.get('a.txt'), undefined);
  assert.equal(store.get('b.txt')?.remoteFileId, 'rem-2');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('entry com localMtimeMs nao numerico e descartada', () => {
  const { dir, store } = loadFrom({ 'a.txt': validEntry({ localMtimeMs: 'ontem' }) });
  assert.equal(store.get('a.txt'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('entry nao-objeto e type desconhecido sao descartados', () => {
  const { dir, store } = loadFrom({
    'a.txt': 'lixo',
    'b.txt': validEntry({ path: 'b.txt', type: 'symlink' }),
    'c.txt': validEntry({ path: 'c.txt', type: 'dir' }),
  });
  assert.equal(store.get('a.txt'), undefined);
  assert.equal(store.get('b.txt'), undefined);
  assert.equal(store.get('c.txt')?.type, 'dir');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('journalId e lastUsn malformados normalizam sem lancar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-journal-validation-'));
  const filePath = path.join(dir, 'sync-journal.json');
  fs.writeFileSync(filePath, JSON.stringify({ journalId: 42, lastUsn: 'x', entries: {} }));
  const store = new SyncJournalStore(filePath);
  assert.equal(store.journalId, null);
  assert.equal(store.lastUsn, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
