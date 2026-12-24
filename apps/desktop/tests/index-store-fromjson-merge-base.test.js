'use strict';
// Regression (A1): applying an external index document via fromJSON and then
// saving must not roll memory back to the on-disk state. The 3-way merge base
// (_baseJson) is "the state last known to be on disk"; fromJSON is an external
// replace of the in-memory tree, so it must not redefine that base. Before the
// fix, base became the applied doc, so merge(base, memory=base, disk) returned
// disk and every node applied by fromJSON vanished from memory and from disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const { IndexStore } = require('../src/index-store');

class MemoryFs {
  constructor() {
    this.files = new Map();
    this.dirs = new Set();
  }

  mkdirSync(dirPath) { this.dirs.add(dirPath); }

  readFileSync(filePath, encoding) {
    assert.equal(encoding, 'utf8');
    if (!this.files.has(filePath)) throw Object.assign(new Error(`ENOENT ${filePath}`), { code: 'ENOENT' });
    return this.files.get(filePath);
  }

  writeFileSync(filePath, data) { this.files.set(filePath, String(data)); }

  writeFileExclusiveSync(filePath, data) {
    if (this.files.has(filePath)) throw Object.assign(new Error(`EEXIST ${filePath}`), { code: 'EEXIST' });
    this.files.set(filePath, String(data));
  }

  unlinkSync(filePath) { this.files.delete(filePath); }

  renameSync(fromPath, toPath) {
    this.files.set(toPath, this.files.get(fromPath));
    this.files.delete(fromPath);
  }
}

function fileNode(nodePath, msgId) {
  return { path: nodePath, type: 'file', size: 5, parts: [{ msgId, size: 5 }], mtime: 1 };
}

function rootNode() {
  return { path: '/', type: 'dir', mtime: 1, ctime: 1 };
}

function storedFilePaths(store) {
  return store.allNodes().filter((node) => node.type === 'file').map((node) => node.path).sort();
}

function diskFilePaths(fake, indexFile) {
  const doc = JSON.parse(fake.files.get(indexFile));
  return doc.nodes.filter((node) => node.type === 'file').map((node) => node.path).sort();
}

test('preserva nos aplicados por fromJSON quando o disco nao mudou', async () => {
  const indexFile = '/fake/indice.json';
  const fake = new MemoryFs();
  fake.files.set(indexFile, JSON.stringify({
    rev: 5,
    nodes: [rootNode(), fileNode('/a.jpg', 1)],
    meta: {},
  }));

  const store = new IndexStore(indexFile, { fs: fake });
  assert.equal(store.load(), true);

  store.putFile('/novo.jpg', { size: 5, parts: [{ msgId: 2, size: 5 }], mtime: 1 });
  store.fromJSON({
    rev: 9,
    nodes: [rootNode(), fileNode('/a.jpg', 1), fileNode('/novo.jpg', 2), fileNode('/remoto.jpg', 3)],
    meta: {},
  });

  await store.saveNow();
  await store.flushSave();

  const expected = ['/a.jpg', '/novo.jpg', '/remoto.jpg'];
  assert.deepEqual(storedFilePaths(store), expected,
    'a memoria nao pode regredir ao estado do disco depois do save');
  assert.deepEqual(diskFilePaths(fake, indexFile), expected,
    'os nos aplicados por fromJSON precisam chegar ao disco');

  // Um segundo save sem alteracoes nao pode reverter o que ja foi persistido.
  store.changed();
  await store.saveNow();
  await store.flushSave();
  assert.deepEqual(storedFilePaths(store), expected);
  assert.deepEqual(diskFilePaths(fake, indexFile), expected);
});

test('dois escritores: disco divergente da base nao deixa o _baseJson defasado', async () => {
  const indexFile = '/fake/indice.json';
  const fake = new MemoryFs();
  fake.files.set(indexFile, JSON.stringify({
    rev: 5,
    nodes: [rootNode(), fileNode('/a.jpg', 1)],
    meta: {},
  }));

  const first = new IndexStore(indexFile, { fs: fake });
  const second = new IndexStore(indexFile, { fs: fake });
  assert.equal(first.load(), true);
  assert.equal(second.load(), true);

  // Writer 1 applies a remote index (fromJSON) without saving yet.
  first.fromJSON({
    rev: 9,
    nodes: [rootNode(), fileNode('/a.jpg', 1), fileNode('/remoto.jpg', 3)],
    meta: {},
  });

  // Writer 2 publishes its own version in between, so disk diverges from the
  // base both writers loaded.
  second.putFile('/outro.jpg', { size: 5, parts: [{ msgId: 4, size: 5 }], mtime: 1 });
  await second.saveNow();
  await second.flushSave();
  assert.deepEqual(diskFilePaths(fake, indexFile), ['/a.jpg', '/outro.jpg']);

  await first.saveNow();
  await first.flushSave();

  const expected = ['/a.jpg', '/outro.jpg', '/remoto.jpg'];
  assert.deepEqual(diskFilePaths(fake, indexFile), expected,
    'o merge 3-way precisa manter o que o outro escritor publicou e o que veio por fromJSON');
  assert.deepEqual(storedFilePaths(first), expected, 'a memoria do primeiro escritor acompanha o merge');
});
