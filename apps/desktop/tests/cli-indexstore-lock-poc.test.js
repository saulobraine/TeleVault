'use strict';
// PoC ONLY (lot 7): multi-process lock around IndexStore.saveNow, prototyped
// in test over the injected fs seam from the previous lot. Production
// IndexStore is NOT modified by this file.
//
// Design choice: bounded retry, then a named busy failure
// ('index-lock-busy'), never an unbounded wait. saveNow is synchronous (also
// driven by a debounce timer), so an unbounded spin would block the event
// loop and deadlock against a crashed holder; a short spin covers normal
// millisecond contention, and the caller retries the whole
// load->mutate->save cycle, which is safe because reload happens under lock.
// Crash recovery: holder timestamp inside the lock file; a lock older than
// staleMs may be taken over. Release only deletes the lock when the owner
// token still matches.
//
// Required seam extension for production (design only, not implemented):
// IndexStoreFs += writeFileExclusiveSync(path, data) (real fs: flag 'wx')
// and unlinkSync(path). The current production seam has neither.

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { IndexStore } = require('../src/index-store');

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

class MemoryFs {
  constructor() {
    this.files = new Map();
    this.dirs = new Set();
    this.writePaths = [];
  }

  mkdirSync(dirPath) {
    this.dirs.add(dirPath);
  }

  readFileSync(filePath, encoding) {
    assert.equal(encoding, 'utf8');
    if (!this.files.has(filePath)) throw codedError('ENOENT', `ENOENT ${filePath}`);
    return this.files.get(filePath);
  }

  writeFileSync(filePath, data) {
    this.writePaths.push(filePath);
    this.files.set(filePath, String(data));
  }

  writeFileExclusiveSync(filePath, data) {
    if (this.files.has(filePath)) throw codedError('EEXIST', `EEXIST ${filePath}`);
    this.files.set(filePath, String(data));
  }

  unlinkSync(filePath) {
    if (!this.files.has(filePath)) throw codedError('ENOENT', `ENOENT ${filePath}`);
    this.files.delete(filePath);
  }

  renameSync(fromPath, toPath) {
    if (!this.files.has(fromPath)) throw codedError('ENOENT', `ENOENT ${fromPath}`);
    this.files.set(toPath, this.files.get(fromPath));
    this.files.delete(fromPath);
  }
}

class IndexLockBusyError extends Error {
  constructor() {
    super('index-lock-busy');
    this.name = 'IndexLockBusyError';
    this.code = 'index-lock-busy';
  }
}

function lockPathOf(indexFile) {
  // Distinct suffix from production's `${index}.lock`: this legacy PoC wraps
  // saveNow, which now acquires the real lock internally; reusing the same
  // path would double-acquire and self-deadlock into busy.
  return `${indexFile}.poc-lock`;
}

function acquireIndexLock(fakeFs, indexFile, options) {
  const lockPath = lockPathOf(indexFile);
  const deadline = options.now() + options.timeoutMs;
  for (;;) {
    const token = `${process.pid}:${randomUUID()}:${options.now()}`;
    try {
      fakeFs.writeFileExclusiveSync(lockPath, token);
      return { lockPath, token };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const holderToken = fakeFs.readFileSync(lockPath, 'utf8');
        const holderTimestamp = Number(holderToken.split(':').pop());
        if (options.now() - holderTimestamp > options.staleMs) {
          fakeFs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock vanished between create attempt and read: retry immediately.
      }
      if (options.now() >= deadline) throw new IndexLockBusyError();
      options.wait(options.retryIntervalMs);
    }
  }
}

function releaseIndexLock(fakeFs, handle) {
  try {
    if (fakeFs.readFileSync(handle.lockPath, 'utf8') === handle.token) {
      fakeFs.unlinkSync(handle.lockPath);
    }
  } catch {
    // Already gone or stolen: releasing must never throw or delete others'.
  }
}

async function saveUnderLock(store, fakeFs, indexFile, options, mutate) {
  const handle = acquireIndexLock(fakeFs, indexFile, options);
  try {
    store.load();
    mutate(store);
    await store.saveNow();
  } finally {
    releaseIndexLock(fakeFs, handle);
  }
}

function fakeClockOptions(clock) {
  return {
    now: () => clock.t,
    wait: (ms) => { clock.t += ms; },
    timeoutMs: 100,
    retryIntervalMs: 25,
    staleMs: 30000,
  };
}

async function runLockedRound(round, firstKey) {
  const indexFile = 'indice.json';
  const fakeFs = new MemoryFs();
  const clock = { t: 1000000 };
  const options = fakeClockOptions(clock);
  const writers = {
    a: { path: '/a.txt', size: 10 },
    b: { path: '/b.txt', size: 20 },
  };
  const secondKey = firstKey === 'a' ? 'b' : 'a';

  const seed = new IndexStore(indexFile, { fs: fakeFs });
  seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
  await seed.saveNow();
  fakeFs.writePaths.length = 0;

  const firstStore = new IndexStore(indexFile, { fs: fakeFs });
  const secondStore = new IndexStore(indexFile, { fs: fakeFs });
  assert.equal(firstStore.load(), true);
  assert.equal(secondStore.load(), true);

  const handle = acquireIndexLock(fakeFs, indexFile, options);
  firstStore.putFile(writers[firstKey].path, { size: writers[firstKey].size, parts: [], mtime: 100 });

  let busyError;
  try {
    acquireIndexLock(fakeFs, indexFile, options);
  } catch (error) {
    busyError = error;
  }
  assert.ok(busyError instanceof IndexLockBusyError, `round=${round}: segundo acquire deveria falhar busy nomeado`);
  assert.equal(busyError.code, 'index-lock-busy');

  const duringContention = JSON.parse(fakeFs.files.get(indexFile));
  assert.deepEqual(
    duringContention.nodes.map((node) => node.path).sort(),
    ['/', '/seed.txt'],
    `round=${round}: nada pode commitar enquanto o lock está ocupado`,
  );

  await firstStore.saveNow();
  releaseIndexLock(fakeFs, handle);

  await saveUnderLock(secondStore, fakeFs, indexFile, options, (store) => {
    store.putFile(writers[secondKey].path, { size: writers[secondKey].size, parts: [], mtime: 200 });
  });

  const parsed = JSON.parse(fakeFs.files.get(indexFile));
  const finalPaths = parsed.nodes.map((node) => node.path).sort();
  assert.deepEqual(
    finalPaths,
    ['/', writers.a.path, writers.b.path, '/seed.txt'],
    `round=${round}: retry sob lock deve preservar os dois updates (sem lost-update)`,
  );
  assert.equal(fakeFs.files.has(lockPathOf(indexFile)), false, `round=${round}: lock residual`);
  const tmpPaths = fakeFs.writePaths.filter((written) => written.includes('.tmp-'));
  assert.equal(new Set(tmpPaths).size, tmpPaths.length, `round=${round}: tmp paths devem ser únicos`);
  return { round, firstKey, tmpCount: tmpPaths.length };
}

test('poc lock: save concorrente com busy nomeado + retry sob lock não perde update (3 rodadas da sonda)', async (t) => {
  const firstWriters = ['a', 'b', 'a'];
  for (let round = 1; round <= 3; round++) {
    const outcome = await runLockedRound(round, firstWriters[round - 1]);
    t.diagnostic(
      `round=${round} first=${outcome.firstKey} tmpSaves=${outcome.tmpCount} outcome=no-lost-update`,
    );
  }
});

test('poc lock: lock órfão velho é assumido (stale) e release de não-dono não apaga lock alheio', () => {
  const indexFile = 'indice.json';
  const fakeFs = new MemoryFs();
  const clock = { t: 10000000 };
  const options = fakeClockOptions(clock);
  const lockPath = lockPathOf(indexFile);

  fakeFs.writeFileExclusiveSync(lockPath, `999:${randomUUID()}:${clock.t - 60000}`);
  const stolen = acquireIndexLock(fakeFs, indexFile, options);
  assert.notEqual(stolen.token.split(':')[0], '999', 'lock velho deve ser assumido com token novo');
  releaseIndexLock(fakeFs, { lockPath, token: 'token-de-outro-dono' });
  assert.equal(fakeFs.files.has(lockPath), true, 'release de não-dono não pode apagar lock alheio');
  releaseIndexLock(fakeFs, stolen);
  assert.equal(fakeFs.files.has(lockPath), false, 'release do dono apaga o lock');

  fakeFs.writeFileExclusiveSync(lockPath, `999:${randomUUID()}:${clock.t}`);
  let busyError;
  try {
    acquireIndexLock(fakeFs, indexFile, options);
  } catch (error) {
    busyError = error;
  }
  assert.ok(busyError instanceof IndexLockBusyError, 'lock fresco não pode ser roubado antes do staleMs');
  assert.equal(busyError.code, 'index-lock-busy');
});
