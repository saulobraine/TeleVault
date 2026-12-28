'use strict';
// Deterministic seam proof: IndexStore accepts an injected in-memory fs via
// constructor(file, { fs }) and saveNow writes a unique tmp per save. Two
// stores sharing one fake fs simulate concurrent saves without torn JSON
// and without tmp collisions. saveNow now also takes the lockfile
// (busy/stale below) and reloads-merges disk state under lock, so simulated
// concurrent saves preserve both updates instead of last-writer-wins.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore, IndexLockBusyError } = require('../src/index-store');

function enoent(filePath) {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, open '${filePath}'`),
    { code: 'ENOENT' },
  );
}

class MemoryFs {
  constructor() {
    this.files = new Map();
    this.dirs = new Set();
    this.writePaths = [];
    this.renamePairs = [];
    this.exclusiveWrites = [];
  }

  mkdirSync(dirPath) {
    this.dirs.add(dirPath);
  }

  readFileSync(filePath, encoding) {
    assert.equal(encoding, 'utf8');
    if (!this.files.has(filePath)) throw enoent(filePath);
    return this.files.get(filePath);
  }

  writeFileSync(filePath, data) {
    this.writePaths.push(filePath);
    this.files.set(filePath, String(data));
  }

  writeFileExclusiveSync(filePath, data) {
    this.exclusiveWrites.push(filePath);
    if (this.files.has(filePath)) throw Object.assign(new Error(`EEXIST ${filePath}`), { code: 'EEXIST' });
    this.files.set(filePath, String(data));
  }

  unlinkSync(filePath) {
    if (!this.files.has(filePath)) throw enoent(filePath);
    this.files.delete(filePath);
  }

  renameSync(fromPath, toPath) {
    if (!this.files.has(fromPath)) throw enoent(fromPath);
    this.renamePairs.push([fromPath, toPath]);
    this.files.set(toPath, this.files.get(fromPath));
    this.files.delete(fromPath);
  }
}

function tmpPatternFor(indexFile) {
  const escaped = indexFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\.tmp-${process.pid}-[0-9a-f-]+$`);
}

test('seam: load/saveNow via fs fake em memória sem tocar o disco', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-indexstore-seam-'));
  const indexFile = path.join(baseDir, 'fake-root', 'indice.json');
  const fake = new MemoryFs();
  try {
    const missing = new IndexStore(indexFile, { fs: fake });
    assert.equal(missing.load(), false, 'arquivo ausente no fake: load devolve false');

    const seed = new IndexStore(indexFile, { fs: fake });
    seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
    await seed.saveNow();

    assert.equal(fake.files.has(indexFile), true, 'saveNow deve escrever no fake, não no disco');
    assert.equal(fs.existsSync(indexFile), false, 'disco real não pode ser tocado via fake');
    assert.equal(fake.writePaths.length, 1);
    assert.match(fake.writePaths[0], tmpPatternFor(indexFile));

    const reader = new IndexStore(indexFile, { fs: fake });
    assert.equal(reader.load(), true, 'load deve ler do fake injetado');
    assert.equal(reader.get('/seed.txt')?.type, 'file');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('seam: dois stores com fs fake compartilham save concorrente simulado sem torn-json e com tmp distintos', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-indexstore-seam2-'));
  const indexFile = path.join(baseDir, 'fake-root', 'indice.json');
  const fake = new MemoryFs();
  try {
    const seed = new IndexStore(indexFile, { fs: fake });
    seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
    await seed.saveNow();
    fake.writePaths.length = 0;

    const storeA = new IndexStore(indexFile, { fs: fake });
    const storeB = new IndexStore(indexFile, { fs: fake });
    assert.equal(storeA.load(), true);
    assert.equal(storeB.load(), true);
    storeA.putFile('/a.txt', { size: 10, parts: [], mtime: 100 });
    storeB.putFile('/b.txt', { size: 20, parts: [], mtime: 200 });

    await storeA.saveNow();
    await storeB.saveNow();

    assert.equal(fake.writePaths.length, 2, 'cada saveNow escreve exatamente um tmp');
    assert.equal(new Set(fake.writePaths).size, 2, 'tmp de cada save deve ser único');
    for (const tmpPath of fake.writePaths) assert.match(tmpPath, tmpPatternFor(indexFile));
    assert.deepEqual([...fake.files.keys()], [indexFile], 'nenhum tmp pode sobrar após rename');

    const parsed = JSON.parse(fake.files.get(indexFile));
    const finalPaths = parsed.nodes.map((node) => node.path).sort();
    assert.ok(finalPaths.includes('/seed.txt'), 'seed deve sobreviver ao save concorrente');
    // Com lock + reload/merge sob lock: os dois updates sobrevivem.
    assert.deepEqual(finalPaths, ['/', '/a.txt', '/b.txt', '/seed.txt']);
    assert.equal(fake.files.has(`${indexFile}.lock`), false, 'lock deve ser liberado ao fim do save');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('seam: default sem deps continua usando fs real em TEMP', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-indexstore-seam3-'));
  const indexFile = path.join(baseDir, 'real', 'indice.json');
  try {
    const writer = new IndexStore(indexFile);
    writer.putFile('/real.txt', { size: 3, parts: [], mtime: 5 });
    await writer.saveNow();
    assert.equal(fs.existsSync(indexFile), true);
    assert.equal(fs.readdirSync(path.dirname(indexFile)).some((name) => name.includes('.tmp-')), false);

    const reader = new IndexStore(indexFile);
    assert.equal(reader.load(), true);
    assert.equal(reader.get('/real.txt')?.type, 'file');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

async function seededFakeIndex() {
  const fake = new MemoryFs();
  const indexFile = 'indice.json';
  const seed = new IndexStore(indexFile, { fs: fake });
  seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
  await seed.saveNow();
  return { fake, indexFile };
}

function lockDeps(fake, clock) {
  return {
    fs: fake,
    now: () => clock.t,
    waitForLockRetry: (ms) => { clock.t += ms; },
  };
}

test('lock: lock fresco de outro dono faz saveNow falhar index-lock-busy nomeado sem tocar o índice', async () => {
  const { fake, indexFile } = await seededFakeIndex();
  const clock = { t: 1000000 };
  fake.writeFileExclusiveSync(`${indexFile}.lock`, `999:uuid-externo:${clock.t}`);
  const contentBefore = fake.files.get(indexFile);
  const store = new IndexStore(indexFile, lockDeps(fake, clock));
  assert.equal(store.load(), true);
  store.putFile('/blocked.txt', { size: 5, parts: [], mtime: 50 });

  let thrown;
  try {
    await store.saveNow();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof IndexLockBusyError, `esperava IndexLockBusyError, veio ${thrown}`);
  assert.equal(thrown.code, 'index-lock-busy');
  assert.equal(fake.files.get(indexFile), contentBefore, 'índice não pode mudar sob busy');
  assert.equal(fake.files.has(`${indexFile}.lock`), true, 'lock alheio fresco não pode ser roubado/apagado');
});

test('lock: EPERM do Windows em lock existente é tratado como contenção, não como falha de permissão', async () => {
  const fake = new MemoryFs();
  const indexFile = 'indice.json';
  const seed = new IndexStore(indexFile, { fs: fake });
  seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
  await seed.saveNow();

  // Windows can report EPERM for an exclusive create that collides with an
  // existing file. Keep all other EPERM cases visible as real permission errors.
  fake.writeFileExclusiveSync = function writeExclusiveWithWindowsCode(filePath, data) {
    if (this.files.has(filePath)) {
      throw Object.assign(new Error(`EPERM ${filePath}`), { code: 'EPERM' });
    }
    MemoryFs.prototype.writeFileExclusiveSync.call(this, filePath, data);
  };

  const clock = { t: 1000000 };
  fake.writeFileExclusiveSync(`${indexFile}.lock`, `999:uuid-externo:${clock.t}`);
  const contentBefore = fake.files.get(indexFile);
  const store = new IndexStore(indexFile, lockDeps(fake, clock));
  assert.equal(store.load(), true);
  store.putFile('/blocked.txt', { size: 5, parts: [], mtime: 50 });

  await assert.rejects(store.saveNow(), (error) => error instanceof IndexLockBusyError);
  assert.equal(fake.files.get(indexFile), contentBefore, 'índice não pode mudar sob busy');
  assert.equal(fake.files.has(`${indexFile}.lock`), true, 'lock alheio fresco não pode ser roubado/apagado');
});

test('lock: lock órfão além do stale é assumido, save persiste e lock é liberado ao fim', async () => {
  const { fake, indexFile } = await seededFakeIndex();
  const clock = { t: 10000000 };
  fake.writeFileExclusiveSync(`${indexFile}.lock`, `999:uuid-orfa:${clock.t - 60000}`);
  const store = new IndexStore(indexFile, lockDeps(fake, clock));
  assert.equal(store.load(), true);
  store.putFile('/saved.txt', { size: 5, parts: [], mtime: 50 });

  await store.saveNow();

  assert.ok(fake.exclusiveWrites.includes(`${indexFile}.lock`), 'saveNow deve tentar o lockfile');
  assert.equal(fake.files.has(`${indexFile}.lock`), false, 'lock assumido deve ser liberado ao fim');
  const parsed = JSON.parse(fake.files.get(indexFile));
  const finalPaths = parsed.nodes.map((node) => node.path).sort();
  assert.deepEqual(finalPaths, ['/', '/saved.txt', '/seed.txt']);
});

test('P2 lock: backoff async mantem o event loop vivo sob contencao e salva apos o hold (sem spin)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p2-async-'));
  const file = path.join(dir, 'indice.json');
  const lockPath = `${file}.lock`;
  try {
    // External fresh holder for 250ms (not controlled by the store clock).
    fs.writeFileSync(lockPath, `999:uuid:${Date.now()}`, { flag: 'wx' });
    const releaser = setTimeout(() => { try { fs.unlinkSync(lockPath); } catch {} }, 250);
    let ticks = 0;
    const probe = setInterval(() => { ticks++; }, 5);
    const store = new IndexStore(file, { lockTimeoutMs: 2000, lockRetryIntervalMs: 10 });
    store.putFile('/async.txt', { size: 1, parts: [], mtime: 1 });
    const t0 = Date.now();
    await store.saveNow();
    const elapsed = Date.now() - t0;
    clearInterval(probe);
    clearTimeout(releaser);
    assert.ok(ticks > 3, `event loop deve seguir vivo durante o retry async (ticks=${ticks})`);
    assert.ok(elapsed >= 200, `save deve aguardar o hold sem spin (elapsed=${elapsed}ms)`);
    assert.ok(store.get('/async.txt'), 'save persiste apos liberar o lock');
    assert.equal(fs.existsSync(lockPath), false, 'lock liberado ao fim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 telemetria: timer com lock ocupado nomeia retries e respeita teto com erro no flushSave', async () => {
  const { fake, indexFile } = await seededFakeIndex();
  const clock = { t: 2000000 };
  fake.writeFileExclusiveSync(`${indexFile}.lock`, `999:uuid:${clock.t}`);
  const retries = [];
  const store = new IndexStore(indexFile, {
    ...lockDeps(fake, clock),
    maxLockRetries: 2,
    onLockRetry: (info) => retries.push(info.attempt),
  });
  assert.equal(store.load(), true);
  store.putFile('/retry.txt', { size: 1, parts: [], mtime: 1 });
  // Drive the timer path directly: changed() schedules; wait past 500ms
  // timers (fake clock waitForLockRetry advances instantly; the reschedule
  // under test is setTimeout(500) real-time).
  store.changed();
  await new Promise((resolve) => setTimeout(resolve, 1800));
  assert.ok(retries.length >= 2, `cada retry busy deve ser nomeado (retries=${JSON.stringify(retries)})`);
  assert.ok(retries.length <= 4, `teto de retries deve parar o loop (retries=${JSON.stringify(retries)})`);
  await assert.rejects(store.flushSave(), (error) => error.code === 'index-lock-busy');
  clearTimeout(store._saveTimer);
});
