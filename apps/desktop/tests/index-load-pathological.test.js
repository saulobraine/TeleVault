'use strict';
// Pathological-but-well-shaped index documents: duplicates, dir/file clashes,
// deep chains and giant part lists must neither hang the load, corrupt the
// previous index, nor crash downstream operations. TEMP files only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');

function seededStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-patho-'));
  const file = path.join(dir, 'index.json');
  const store = new IndexStore(file);
  store.mkdirp('/keep', true);
  store.putFile('/keep/a.txt', { size: 3, parts: [{ msgId: 1, size: 3 }], mtime: 1 });
  store.saveNow();
  return { dir, file, store, before: store.stats() };
}

function loadDoc(file, store, doc) {
  fs.writeFileSync(file, JSON.stringify(doc));
  return store.load();
}

function assertIntact(store, before) {
  assert.deepEqual(store.stats(), before);
  assert.equal(store.get('/keep/a.txt')?.size, 3);
}

test('paths duplicados com case distinto: ultimo vence, sem travar', () => {
  const { dir, file, store } = seededStore();
  const nodes = [];
  for (let i = 0; i < 2000; i++) {
    nodes.push({ path: `/D${i}/F.TXT`, type: 'file', size: 1, mtime: 1, parts: [{ msgId: i + 1, size: 1 }] });
    nodes.push({ path: `/d${i}/f.txt`, type: 'file', size: 2, mtime: 2, parts: [{ msgId: 900000 + i, size: 2 }] });
  }
  assert.equal(loadDoc(file, store, { rev: 1, nodes, meta: {} }), true);
  assert.equal(store.stats().files, 2000);
  assert.equal(store.get('/d7/f.txt')?.size, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mesmo path como dir e file e rejeitado sem tocar o indice previo', () => {
  const { dir, file, store, before } = seededStore();
  const doc = {
    rev: 1,
    meta: {},
    nodes: [
      { path: '/clash', type: 'dir', mtime: 1, ctime: 1 },
      { path: '/clash', type: 'file', size: 5, mtime: 1, parts: [{ msgId: 1, size: 5 }] },
      { path: '/clash/inner.txt', type: 'file', size: 1, mtime: 1, parts: [{ msgId: 2, size: 1 }] },
    ],
  };
  assert.equal(loadDoc(file, store, doc), false);
  assertIntact(store, before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cadeia profunda (1000 niveis) carrega e opera sem estourar a pilha', () => {
  const { dir, file, store } = seededStore();
  let p = '';
  const nodes = [];
  for (let i = 0; i < 1000; i++) {
    p += `/d${i}`;
    nodes.push({ path: p, type: 'dir', mtime: 1, ctime: 1 });
  }
  const leaf = `${p}/leaf.txt`;
  nodes.push({ path: leaf, type: 'file', size: 1, mtime: 1, parts: [{ msgId: 1, size: 1 }] });
  nodes.reverse();
  assert.equal(loadDoc(file, store, { rev: 1, nodes, meta: {} }), true);
  assert.equal(store.get(leaf)?.size, 1);
  assert.equal(store.remove(leaf).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parts gigantes (200k) carregam e remove nao estoura a pilha', () => {
  const { dir, file, store } = seededStore();
  const parts = [];
  for (let i = 0; i < 200000; i++) parts.push({ msgId: i + 1, size: 10, encSize: 20 });
  const doc = { rev: 1, nodes: [{ path: '/big.bin', type: 'file', size: 2000000, mtime: 1, parts }], meta: {} };
  assert.equal(loadDoc(file, store, doc), true);
  assert.equal(store.remove('/big.bin').length, 200000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('20k nodes rasos carregam (baseline de performance do load)', () => {
  const { dir, file, store } = seededStore();
  const nodes = [{ path: '/wide', type: 'dir', mtime: 1, ctime: 1 }];
  for (let i = 0; i < 20000; i++) {
    nodes.push({ path: `/wide/f${i}`, type: 'file', size: 1, mtime: 1, parts: [{ msgId: i + 1, size: 1 }] });
  }
  const started = process.hrtime.bigint();
  assert.equal(loadDoc(file, store, { rev: 1, nodes, meta: {} }), true);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
  assert.ok(elapsedMs < 5000, `load de 20k nodes levou ${elapsedMs.toFixed(0)}ms`);
  assert.equal(store.stats().files, 20000);
  fs.rmSync(dir, { recursive: true, force: true });
});
