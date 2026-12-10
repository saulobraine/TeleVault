'use strict';
// Regressions: (P2) path memo must be cleared even when load throws midway;
// (deep) subtree ops must not overflow the stack on deep chains.
// TEMP files only; no network/profile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');
const { _indexPathMemoSizeForTest } = require('../src/index-store/serialization');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-memo-deep-'));
  const file = path.join(dir, 'index.json');
  return { dir, file, store: new IndexStore(file) };
}

test('memo limpa apos throw de validacao no meio do load', () => {
  const { dir, file, store } = tempStore();
  store.mkdirp('/keep', true);
  store.saveNow();
  // Valid prefix primes the memo via validate? No: shape throw happens before
  // priming, but a file-as-parent doc throws in ancestor check — memo must
  // still be empty afterwards (priming never ran, clear must not be skipped).
  fs.writeFileSync(file, JSON.stringify({
    rev: 1,
    nodes: [
      { path: '/a', type: 'file', size: 1, mtime: 1, parts: [{ msgId: 1, size: 1 }] },
      { path: '/a/b.txt', type: 'file', size: 1, mtime: 1, parts: [{ msgId: 2, size: 1 }] },
    ],
    meta: {},
  }));
  assert.equal(store.load(), false);
  assert.equal(_indexPathMemoSizeForTest(), 0, 'memo deve estar limpo apos load rejeitado');
  assert.equal(store.get('/keep')?.type, 'dir');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('memo limpa quando _insert lanca no meio do load', () => {
  const { dir, store } = tempStore();
  store.mkdirp('/keep', true);
  // Host whose _insert throws on the 2nd node: prime ran, clear must still fire.
  let calls = 0;
  const doc = {
    rev: 1,
    nodes: [
      { path: '/x', type: 'dir', mtime: 1, ctime: 1 },
      { path: '/x/y.txt', type: 'file', size: 1, mtime: 1, parts: [{ msgId: 1, size: 1 }] },
      { path: '/x/z.txt', type: 'file', size: 1, mtime: 1, parts: [{ msgId: 2, size: 1 }] },
    ],
    meta: {},
  };
  const { applyIndexJson } = require('../src/index-store/serialization');
  const fakeHost = {
    _reset() {},
    replaceAll() {},
    allNodes() { return []; },
    revision() { return 0; },
    metaSnapshot() { return {}; },
    _insert() { calls++; if (calls === 2) throw new Error('insert-boom'); },
  };
  assert.throws(() => applyIndexJson(fakeHost, doc), /insert-boom/);
  assert.equal(_indexPathMemoSizeForTest(), 0, 'memo deve estar limpo apos throw no _insert');
  fs.rmSync(dir, { recursive: true, force: true });
});

function buildChain(store, levels) {
  let p = '';
  for (let i = 0; i < levels; i++) {
    p += `/d${i}`;
    store._insert({ path: p, type: 'dir', mtime: 1, ctime: 1 });
  }
  const leaf = `${p}/leaf.txt`;
  store._insert({ path: leaf, type: 'file', size: 1, mtime: 1, parts: [{ msgId: 42, size: 1 }] });
  return leaf;
}

test('collectSubtree/removeSubtree iterativos em cadeia profunda (20k)', () => {
  const { dir, store } = tempStore();
  const leaf = buildChain(store, 20000);
  assert.equal(store.stats().dirs, 20000);
  assert.equal(store._collectSubtree('/d0').length, 20001);
  const removed = store.remove('/d0');
  assert.deepEqual(removed, [{ msgId: 42, size: 1 }]);
  assert.equal(store.get(leaf), null);
  assert.deepEqual(store.stats(), { files: 0, dirs: 0, bytes: 0 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('copy/move de subtree profundo (5k) nao estouram a pilha', () => {
  const { dir, store } = tempStore();
  const leaf = buildChain(store, 5000);
  store.copy('/d0', '/copy');
  assert.equal(store.get(leaf.replace('/d0', '/copy'))?.size, 1);
  store.move('/copy', '/moved');
  assert.equal(store.get(leaf.replace('/d0', '/moved'))?.size, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
