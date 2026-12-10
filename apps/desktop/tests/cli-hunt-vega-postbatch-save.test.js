'use strict';
// Regime §17 (final7): conclusões contínuas pós-lote chamam changed() sem
// parar; o debounce de 500ms em _scheduleSave é rearmado a cada chamada, logo
// NENHUM save local dispara enquanto o regime dura — e o backup remoto de 30s
// (engine-facade _scheduleBackup, debounce puro) idem: zero 'Índice salvo'.
// Contrato: save local dispara sob regime contínuo por teto absoluto a partir
// do primeiro changed() pendente; o debounce segue valendo em rajadas curtas,
// e o save pós-dreno persiste todas as conclusões.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');

function enoent(filePath) {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, open '${filePath}'`),
    { code: 'ENOENT' },
  );
}

class MemoryFs {
  constructor() {
    this.files = new Map();
    this.renames = 0;
  }

  mkdirSync() {}

  readFileSync(filePath, encoding) {
    assert.equal(encoding, 'utf8');
    if (!this.files.has(filePath)) throw enoent(filePath);
    return this.files.get(filePath);
  }

  writeFileSync(filePath, data) {
    this.files.set(filePath, String(data));
  }

  writeFileExclusiveSync(filePath, data) {
    if (this.files.has(filePath)) throw Object.assign(new Error(`EEXIST ${filePath}`), { code: 'EEXIST' });
    this.files.set(filePath, String(data));
  }

  unlinkSync(filePath) {
    if (!this.files.has(filePath)) throw enoent(filePath);
    this.files.delete(filePath);
  }

  renameSync(fromPath, toPath) {
    if (!this.files.has(fromPath)) throw enoent(fromPath);
    this.renames += 1;
    this.files.set(toPath, this.files.get(fromPath));
    this.files.delete(fromPath);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStore() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-postbatch-'));
  const indexFile = path.join(baseDir, 'indice.json');
  const fake = new MemoryFs();
  const store = new IndexStore(indexFile, { fs: fake });
  return { baseDir, indexFile, fake, store };
}

test('changed() continuo: save local dispara sob regime (teto), nao so apos dreno', { timeout: 20000 }, async () => {
  const { baseDir, indexFile, fake, store } = makeStore();
  try {
    store.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
    await store.flushSave();
    const renamesAfterSeed = fake.renames;

    // Regime §17: conclusões a cada 100ms por ~1.8s (debounce é 500ms).
    const regimeStart = Date.now();
    let i = 0;
    while (Date.now() - regimeStart < 1800) {
      store.putFile(`/part-${i}.bin`, { size: 10, parts: [], mtime: 100 + i });
      i++;
      await sleep(100);
    }

    assert.ok(fake.renames > renamesAfterSeed,
      'save local deve disparar DURANTE changed() continuo (teto absoluto), nao apenas no dreno');

    // Pós-dreno: tudo persiste.
    await sleep(900);
    const reader = new IndexStore(indexFile, { fs: fake });
    assert.equal(reader.load(), true);
    assert.equal(reader.get(`/part-${i - 1}.bin`)?.type, 'file');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('pos-dreno: ultima conclusao persiste pelo debounce sem saveNow do chamador', { timeout: 20000 }, async () => {
  const { baseDir, indexFile, fake, store } = makeStore();
  try {
    store.putFile('/lote-a.txt', { size: 5, parts: [], mtime: 1 });
    await sleep(900);
    assert.ok(fake.files.has(indexFile), 'índice deve existir no fake após o dreno');
    const reader = new IndexStore(indexFile, { fs: fake });
    assert.equal(reader.load(), true);
    assert.equal(reader.get('/lote-a.txt')?.type, 'file');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
