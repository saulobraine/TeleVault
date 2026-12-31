'use strict';
// Multi-process probe for IndexStore.saveNow (lot 5): can two child
// processes safely write the same index through an injectable fs seam?
//
// Findings pinned here (production untouched this wave):
// - No seam existed at probe time: IndexStore's constructor took only the
//   file path (src/index-store/index-store.ts:31) and node:fs was captured
//   at import (:4), used directly in load (:55) and saveNow (:101-104).
//   Superseded by the authorized seam correction (IndexStoreFs + unique
//   tmp); the multi-process lost-update probe below remains valid.
// - saveNow uses a fixed shared tmp (`file + '.tmp'`, :102) with no lock and
//   no rev/CAS check, so concurrent writers lose updates or collide on tmp.
//
// Smallest seam design (NOT implemented this wave):
//   constructor(file, deps?: { fs?: IndexFs }) defaulting to node:fs, with
//   IndexFs = { mkdirSync, readFileSync, writeFileSync, renameSync }; plus a
//   per-save unique tmp (`${file}.tmp-${process.pid}-${randomUUID()}`).
//   True multi-process safety additionally needs a lock (or reload+rev CAS)
//   around load->merge->save; fs injection alone only makes it testable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { IndexStore } = require('../src/index-store');

const INDEX_STORE_PATH = path.join(__dirname, '..', 'src', 'index-store', 'index-store.js');
const CHILD_TIMEOUT_MS = 30000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnChild(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args]);
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`filho excedeu ${CHILD_TIMEOUT_MS}ms`));
    }, CHILD_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
  });
}

function writeChildScript(dir) {
  const scriptPath = path.join(dir, 'child-writer.cjs');
  const source = `
const fs = require('node:fs');
const path = require('node:path');
const { IndexStore } = require(${JSON.stringify(INDEX_STORE_PATH)});
const [indexFile, ownPath, readyDir] = process.argv.slice(2);
const store = new IndexStore(indexFile);
store.load();
fs.writeFileSync(path.join(readyDir, 'ready-' + process.pid), 'ready');
const goFile = path.join(readyDir, 'go');
const deadline = Date.now() + 15000;
while (!fs.existsSync(goFile)) {
  if (Date.now() > deadline) process.exit(2);
  const until = Date.now() + 5;
  while (Date.now() < until) {}
}
store.putFile(ownPath, { size: 10, parts: [], mtime: 100 });
(async () => {
  try {
    await store.saveNow();
    process.stdout.write('SAVED\\n');
    process.exit(0);
  } catch (error) {
    process.stdout.write('SAVE_FAILED ' + (error.code || error.name) + '\\n');
    process.exit(3);
  }
})();
`;
  fs.writeFileSync(scriptPath, source);
  return scriptPath;
}

async function runProbeRound(baseDir, round) {
  const roundDir = path.join(baseDir, `round-${round}`);
  const readyDir = path.join(roundDir, 'ready');
  fs.mkdirSync(readyDir, { recursive: true });
  const indexFile = path.join(roundDir, 'indice.json');
  const seed = new IndexStore(indexFile);
  seed.putFile('/seed.txt', { size: 1, parts: [], mtime: 1 });
  await seed.saveNow();

  const scriptPath = writeChildScript(roundDir);
  const children = ['/a.txt', '/b.txt'].map((ownPath) => (
    spawnChild(scriptPath, [indexFile, ownPath, readyDir])
  ));

  const deadline = Date.now() + 15000;
  while (fs.readdirSync(readyDir).filter((name) => name.startsWith('ready-')).length < 2) {
    if (Date.now() > deadline) throw new Error(`round=${round}: filhos não sinalizaram prontidão`);
    await sleep(10);
  }
  fs.writeFileSync(path.join(readyDir, 'go'), 'go');

  const results = await Promise.all(children);
  let finalPaths = null;
  let tornJson = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    finalPaths = new Set((parsed.nodes || []).map((node) => node.path));
  } catch {
    tornJson = true;
  }
  const savedCount = results.filter((result) => result.output.includes('SAVED')).length;
  const failedCount = results.filter((result) => result.output.includes('SAVE_FAILED')).length;
  const lockBusyCount = results.filter((result) => result.output.includes('SAVE_FAILED index-lock-busy')).length;
  let outcome;
  if (tornJson) outcome = 'torn-json';
  else if (finalPaths.has('/a.txt') && finalPaths.has('/b.txt') && savedCount === 2) outcome = 'both-survived';
  else if (lockBusyCount > 0) outcome = 'lock-busy-lost-update';
  else if (failedCount > 0) outcome = 'rename-failed-lost-update';
  else outcome = 'lost-update';
  return {
    outcome,
    finalPaths: finalPaths ? [...finalPaths].sort() : null,
    savedCount,
    failedCount,
    statuses: results.map((result) => result.status),
    outputs: results.map((result) => result.output.trim()),
    roundFiles: fs.readdirSync(roundDir).sort(),
  };
}

test('sonda: IndexStore aceita deps.fs desde a correção da seam (construtor de 2 parâmetros)', async () => {
  assert.equal(IndexStore.length, 2, 'construtor público aceita (file, deps?)');
  const store = new IndexStore({});
  // Integrated async pump: invalid path surfaces as a rejected promise
  // (named via flushSave), never a synchronous throw and never silent.
  await assert.rejects(store.saveNow(), TypeError);
  await assert.rejects(store.flushSave(), TypeError);
});

test('sonda: dois processos saveNow no mesmo índice perdem update ou colidem no tmp (3 rodadas TEMP)', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-indexstore-mp-'));
  try {
    for (let round = 1; round <= 3; round++) {
      const probe = await runProbeRound(baseDir, round);
      t.diagnostic(
        `round=${round} outcome=${probe.outcome} saved=${probe.savedCount} failed=${probe.failedCount} `
        + `statuses=${probe.statuses.join(',')} final=${JSON.stringify(probe.finalPaths)} `
        + `outputs=${JSON.stringify(probe.outputs)} files=${probe.roundFiles.join(',')}`,
      );
      assert.equal(
        probe.outcome,
        'both-survived',
        `round=${round}: lock+reload/merge deve preservar os dois updates concorrentes`,
      );
      assert.deepEqual(
        probe.finalPaths,
        ['/', '/a.txt', '/b.txt', '/seed.txt'],
        `round=${round}: índice final deve conter seed e os dois updates`,
      );
      if (probe.finalPaths) {
        assert.ok(
          probe.finalPaths.includes('/seed.txt'),
          `round=${round}: índice resultante legível deve manter o seed`,
        );
      }
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
