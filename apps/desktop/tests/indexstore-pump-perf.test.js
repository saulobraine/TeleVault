'use strict';
// Perf15 regression pin: IndexStore pump write path at production scale.
// Proven band (2026-12-10, 20k nodes, solo rig): flush median 194-209ms
// post-fix vs 410ms pre-fix (full 3-way reload-merge per write). Under
// shared-rig load the post-fix median drifts to ~365ms, overlapping the
// pre-fix regime — wall-clock alone cannot separate them without flake.
// Two independent signals instead:
//   (A) DETERMINISTIC architecture assert (always): when disk == base,
//       the pump performs ZERO fromJSON rebuilds (the expensive merge),
//       yet still persists real + in-place (P1-1) changes. Losing the
//       skip fails this instantly on any machine, load-independent.
//   (B) STATISTICAL soak (diagnostic only): median-of-9 flush latency is
//       reported via t.diagnostic; it FAILS only above a named hard
//       ceiling (900ms = ~2.2x pre-fix median) that catches catastrophic
//       blow-ups, never regime noise. Read the diagnostic line for the
//       day-to-day band (expect ~200-400ms depending on rig load).
// TEMP files only; no profile, network or Electron.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');

const NODE_COUNT = 20000;
const RUNS = 9;
const HARD_CEILING_MS = 900; // catastrophic-blowup alarm only (~2.2x pre-fix median 410ms)

function median(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function seededStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pump-perf-'));
  const file = path.join(dir, 'index.json');
  const store = new IndexStore(file);
  store.mkdirp('/pasta', true);
  for (let i = 0; i < NODE_COUNT; i++) {
    store.putFile(`/pasta/f${i}.txt`, { size: 100, parts: [{ msgId: i + 1, size: 100 }] });
  }
  await store.saveNow();
  await store.flushSave();
  return { dir, file, store };
}

test('pump: disco == base nao reconstrói via fromJSON, mas persiste mudanca real', async (t) => {
  const { dir, store } = await seededStore();
  try {
    // Count full rebuilds (the expensive merge path) during writes.
    let rebuilds = 0;
    const originalFromJSON = store.fromJSON.bind(store);
    store.fromJSON = (data) => { rebuilds++; return originalFromJSON(data); };

    const samples = [];
    for (let run = 0; run < RUNS; run++) {
      store.putFile(`/pasta/f${run}.txt`, { size: 101, parts: [{ msgId: run + 1, size: 101 }] });
      const startedAt = process.hrtime.bigint();
      await store.saveNow();
      await store.flushSave();
      samples.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
    }
    const med = median(samples);
    t.diagnostic(`flush samples(ms)=${samples.map((s) => s.toFixed(0)).join(',')} median=${med.toFixed(0)} hardCeiling=${HARD_CEILING_MS} rebuilds=${rebuilds}`);
    assert.equal(rebuilds, 0, 'disco identico a base nunca pode disparar rebuild/merge completo');
    assert.ok(med < HARD_CEILING_MS, `flush mediana ${med.toFixed(0)}ms acima do teto duro ${HARD_CEILING_MS}ms`);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    assert.equal(saved.nodes.find((n) => n.path === '/pasta/f8.txt')?.size, 101, 'mudanca real persistiu apesar do skip');
  } finally {
    clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mutacao in-place sem changed() persiste com zero rebuilds (contrato P1-1)', async (t) => {
  const { dir, store } = await seededStore();
  try {
    let rebuilds = 0;
    const originalFromJSON = store.fromJSON.bind(store);
    store.fromJSON = (data) => { rebuilds++; return originalFromJSON(data); };

    const revBefore = store.revision();
    const node = store.get('/pasta/f0.txt');
    node.parts[0].msgId = 424242;
    assert.equal(store.revision(), revBefore, 'mutacao in-place nao incrementa rev');
    const samples = [];
    for (let run = 0; run < RUNS; run++) {
      const startedAt = process.hrtime.bigint();
      await store.saveNow();
      await store.flushSave();
      samples.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
      if (run < RUNS - 1) node.parts[0].msgId = 424243 + run;
    }
    const med = median(samples);
    t.diagnostic(`in-place samples(ms)=${samples.map((s) => s.toFixed(0)).join(',')} median=${med.toFixed(0)} hardCeiling=${HARD_CEILING_MS} rebuilds=${rebuilds}`);
    assert.equal(rebuilds, 0, 'skip nao pode reconstruir nem perder mutacao in-place');
    assert.ok(med < HARD_CEILING_MS, `in-place mediana ${med.toFixed(0)}ms acima do teto duro ${HARD_CEILING_MS}ms`);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    assert.equal(saved.nodes.find((n) => n.path === '/pasta/f0.txt')?.parts[0].msgId, 424250, 'ultima mutacao in-place persistida');
  } finally {
    clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('disco divergente ainda mescla e reconstrói (skip nao vira perda de dados)', async () => {
  const { dir, file, store } = await seededStore();
  try {
    let rebuilds = 0;
    const originalFromJSON = store.fromJSON.bind(store);
    store.fromJSON = (data) => { rebuilds++; return originalFromJSON(data); };

    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.nodes.push({ path: '/pasta/remoto.txt', type: 'file', size: 5, mtime: 1, parts: [{ msgId: 777, size: 5 }] });
    disk.rev = (disk.rev || 0) + 1;
    fs.writeFileSync(file, JSON.stringify(disk));
    store.putFile('/pasta/local.txt', { size: 6, parts: [{ msgId: 778, size: 6 }] });
    await store.saveNow();
    await store.flushSave();
    assert.ok(rebuilds >= 1, 'disco divergente deve reconstruir via merge');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const paths = saved.nodes.map((n) => n.path);
    assert.ok(paths.includes('/pasta/remoto.txt'), 'node do outro escritor preservado no merge');
    assert.ok(paths.includes('/pasta/local.txt'), 'node local preservado no merge');
  } finally {
    clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
