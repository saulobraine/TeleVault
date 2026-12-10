'use strict';
// Index document validation on load: malformed documents must be rejected
// without touching the current index state (fail-closed). No disk/network:
// IndexStore over a TEMP file only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-validation-'));
  const file = path.join(dir, 'index.json');
  const store = new IndexStore(file);
  return { dir, file, store };
}

function seedValid(store) {
  store.mkdirp('/docs', true);
  store.putFile('/docs/a.txt', { size: 3, parts: [{ msgId: 7, size: 3 }], mtime: 100 });
  return store.stats();
}

function assertStateIntact(store, before) {
  assert.deepEqual(store.stats(), before);
  assert.equal(store.get('/docs/a.txt')?.size, 3);
}

test('load rejeita documento com nodes nao-array sem tocar o estado', () => {
  const { store, file } = tempStore();
  const before = seedValid(store);
  fs.writeFileSync(file, JSON.stringify({ rev: 9, nodes: 'abc', meta: {} }));
  assert.equal(store.load(), false);
  assertStateIntact(store, before);
});

test('load rejeita node sem path sem sobrescrever a raiz', () => {
  const { store, file } = tempStore();
  const before = seedValid(store);
  fs.writeFileSync(file, JSON.stringify({ rev: 9, nodes: [{ type: 'file', size: 5 }], meta: {} }));
  assert.equal(store.load(), false);
  assertStateIntact(store, before);
  assert.equal(store.get('/')?.type, 'dir');
});

test('load rejeita type invalido', () => {
  const { store, file } = tempStore();
  const before = seedValid(store);
  fs.writeFileSync(file, JSON.stringify({ rev: 9, nodes: [{ path: '/x', type: 'symlink' }], meta: {} }));
  assert.equal(store.load(), false);
  assertStateIntact(store, before);
});

test('load rejeita parts nao-array', () => {
  const { store, file } = tempStore();
  const before = seedValid(store);
  fs.writeFileSync(file, JSON.stringify({ rev: 9, nodes: [{ path: '/f', type: 'file', size: 1, parts: 'nope' }], meta: {} }));
  assert.equal(store.load(), false);
  assertStateIntact(store, before);
});

test('load rejeita node filho de arquivo no mesmo documento', () => {
  const { store, file } = tempStore();
  const before = seedValid(store);
  fs.writeFileSync(file, JSON.stringify({
    rev: 9,
    nodes: [
      { path: '/a', type: 'file', size: 1 },
      { path: '/a/b.txt', type: 'file', size: 1 },
    ],
    meta: {},
  }));
  assert.equal(store.load(), false);
  assertStateIntact(store, before);
});

test('load aceita documento valido e substitui o estado', () => {
  const { store, file } = tempStore();
  seedValid(store);
  fs.writeFileSync(file, JSON.stringify({
    rev: 9,
    nodes: [
      { path: '/novo', type: 'dir', mtime: 1, ctime: 1 },
      { path: '/novo/b.txt', type: 'file', size: 4, mtime: 2, parts: [{ msgId: 9, size: 4 }] },
    ],
    meta: {},
  }));
  assert.equal(store.load(), true);
  assert.equal(store.revision(), 9);
  assert.equal(store.get('/novo/b.txt')?.size, 4);
  assert.equal(store.get('/docs'), null);
});

test('fromJSON rejeita documento malformado sem resetar o estado', () => {
  const { store } = tempStore();
  const before = seedValid(store);
  assert.throws(() => store.fromJSON({ rev: 9, nodes: 'abc' }));
  assertStateIntact(store, before);
});
