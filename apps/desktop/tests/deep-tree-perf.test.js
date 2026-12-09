'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadHelpers() {
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    document: {
      createElement: () => ({}),
      createElementNS: () => ({}),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
    },
    window: { addEventListener() {}, innerWidth: 1400, innerHeight: 900, localStorage: { getItem: () => null, setItem() {} } },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  const load = (rel) => vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  load('renderer/modules/dom.js');
  load('renderer/modules/files-helpers.js');
  return context.TeleVaultUI;
}

function chainEntries(count) {
  const entries = [];
  let p = '';
  for (let i = 0; i < count; i += 1) {
    p += `/d${i}`;
    entries.push({ name: `d${i}`, path: p, type: 'dir', size: 0, mtime: 1000 + i });
  }
  return entries;
}

test('buildFileFolderTree cadeia de 2000 níveis termina em tempo linear (sem quadrático nas strings de caminho)', () => {
  const ui = loadHelpers();
  const entries = chainEntries(2000);
  const start = performance.now();
  const forest = ui.buildFileFolderTree([], entries);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 3000, `construção da cadeia levou ${elapsed.toFixed(0)}ms (quadrática levava ~16s)`);
  assert.equal(forest.length, 1);
  let node = forest[0];
  assert.equal(node.name, 'd0');
  for (let i = 1; i < 2000; i += 1) {
    assert.equal(node.children.length, 1, `nó d${i - 1} tem um filho`);
    node = node.children[0];
  }
  assert.equal(node.name, 'd1999');
  assert.equal(node.path, entries[1999].path);
});

test('buildFileFolderTree preserva contagem da pasta-canal, estado e ordem de inserção', () => {
  const ui = loadHelpers();
  const pastas = [{ path: '/Canal', title: 'Canal', arquivos: 7 }];
  const entries = [
    { name: 'Sub', path: '/Canal/Sub', type: 'dir', itemCount: 3, state: 'error' },
    { name: 'Outra', path: '/Canal/Outra', type: 'dir', itemCount: 0 },
    { name: 'a.pdf', path: '/Canal/a.pdf', type: 'file', size: 1 },
  ];
  const forest = ui.buildFileFolderTree(pastas, entries);
  assert.equal(forest.length, 1);
  assert.equal(forest[0].name, 'Canal');
  assert.equal(forest[0].count, 7);
  assert.equal(forest[0].children.map((c) => c.name).join(','), 'Sub,Outra');
  assert.equal(forest[0].children[0].count, 3);
  assert.equal(forest[0].children[0].state, 'error');
  assert.equal(forest[0].children[0].path, '/Canal/Sub');
});

test('buildDriveSyncSelectiveTree cadeia de 2000 itens termina em tempo linear', () => {
  const ui = loadHelpers();
  const chain = chainEntries(2000);
  const items = chain.map((e, i) => ({ path: `${e.path}/file${i}.pdf`, status: 'upload-eligible', size: 1024 }));
  const start = performance.now();
  const roots = ui.buildDriveSyncSelectiveTree(items);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1200, `árvore seletiva da cadeia levou ${elapsed.toFixed(0)}ms (quadrática levava ~1,9s)`);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].name, 'd0');
  assert.equal(ui.selectiveFolderPaths(roots[0]).length, 2000);
});
