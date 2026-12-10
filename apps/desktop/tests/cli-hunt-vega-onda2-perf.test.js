'use strict';
// Onda 2 perf hunt (planner/jobs pós-merge): synthetic large trees, in-memory
// fakes only. Phases: preview(all), start(all), run(all), preview(selected
// deep dir), createSyncPlan(selected many dirs) vs candidate count, and
// revalidateSyncPlan(selected). Wall-clock + heap deltas via t.diagnostic;
// assertions use generous ceilings that catch super-linear blow-ups only.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createSyncPlan, revalidateSyncPlan } = require('../src/cfapi/sync-planner');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';
const MIB = 1024 * 1024;

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function ordinaryProbe(path) {
  return { path, exists: true, isPlaceholder: false, hydrated: true };
}

/** Deep synthetic tree: folders x files, plus a deep chain folder. */
function syntheticTree(itemCount, folders = 130) {
  const remoteEntries = [];
  const localEntries = [];
  const baseEntries = [];
  const probes = [];
  for (let index = 0; index < itemCount; index += 1) {
    const path = `folder-${index % folders}/sub-${Math.floor(index / folders) % 10}/file-${index}.txt`;
    remoteEntries.push(entry(path));
    localEntries.push(entry(path, { size: 20, mtimeMs: 200 }));
    baseEntries.push(entry(path));
    probes.push(ordinaryProbe(path));
  }
  return { syncRootPath: ROOT, indexRevision: 4, remoteEntries, localEntries, baseEntries, probes };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function measureMedianMs(run, runs = 3) {
  await run();
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    const startedAt = performance.now();
    await run();
    samples.push(performance.now() - startedAt);
  }
  return median(samples);
}

function heapDeltaMiB(before, after) {
  return ((after - before) / MIB).toFixed(1);
}

test('onda2 planner: all vs selected-deep-dir vs selected-many-dirs em 13k', async (t) => {
  const scale = 13000;
  const snapshot = syntheticTree(scale);
  const allRequest = { direction: 'local-to-cloud', scope: { kind: 'all' } };

  const createAllMs = await measureMedianMs(async () => { createSyncPlan(snapshot, allRequest); });
  const planAll = createSyncPlan(snapshot, allRequest);
  assert.equal(planAll.items.length, scale);

  const revalStart = performance.now();
  const validation = revalidateSyncPlan(planAll, snapshot);
  const revalAllMs = performance.now() - revalStart;
  assert.equal(validation.valid, true);

  // Deep partial selection: one folder prefix among 13k candidates.
  const deepRequest = { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['folder-7'] } };
  const createDeepMs = await measureMedianMs(async () => { createSyncPlan(snapshot, deepRequest); });
  const planDeep = createSyncPlan(snapshot, deepRequest);
  t.diagnostic(
    `scale=${scale} createAll=${createAllMs.toFixed(1)}ms revalidateAll=${revalAllMs.toFixed(1)}ms `
    + `createDeepFolder7=${createDeepMs.toFixed(1)}ms deepItems=${planDeep.items.length}`,
  );
  assert.ok(planDeep.items.length > 0 && planDeep.items.length < scale, 'seleção profunda deve filtrar');

  // Many-dir selection: 130 folder prefixes (every folder) — prefix scan stress.
  const manyPaths = Array.from({ length: 130 }, (_unused, index) => `folder-${index}`);
  const manyRequest = { direction: 'local-to-cloud', scope: { kind: 'selected', paths: manyPaths } };
  const createManyMs = await measureMedianMs(async () => { createSyncPlan(snapshot, manyRequest); });
  const planMany = createSyncPlan(snapshot, manyRequest);
  t.diagnostic(`scale=${scale} createManyDirs130=${createManyMs.toFixed(1)}ms manyItems=${planMany.items.length}`);
  // Selected dir paths themselves also become items (130 folders + files).
  assert.ok(planMany.items.length >= scale, `manyItems=${planMany.items.length}`);

  // Ceilings: catch reintroduced super-linear blow-ups, tolerant to load.
  assert.ok(createAllMs < 5000, `createAll explodiu: ${createAllMs}ms`);
  assert.ok(revalAllMs < 5000, `revalidateAll explodiu: ${revalAllMs}ms`);
  assert.ok(createDeepMs < 5000, `createDeep explodiu: ${createDeepMs}ms`);
  assert.ok(createManyMs < 10000, `createManyDirs explodiu: ${createManyMs}ms`);
});

test('onda2 jobs: preview/start/run em 8000 com listener coalescido', async (t) => {
  const itemCount = 8000;
  const snapshot = syntheticTree(itemCount);
  let calls = 0;
  let lastFinished = -1;
  const service = new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal() { return { ok: true }; },
    async getPlaceholder(path) { return ordinaryProbe(path); },
    async materializePlaceholder() { assert.fail('upload direction must not materialize'); },
    async hydratePlaceholder() { assert.fail('upload direction must not hydrate'); },
    onUpdate: (snap) => { calls += 1; lastFinished = snap.finishedItems; },
  });

  const heapBefore = process.memoryUsage().heapUsed;
  const previewStart = performance.now();
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const previewMs = performance.now() - previewStart;
  assert.equal(preview.status, 'ready');

  const startStart = performance.now();
  const started = await service.start(preview.planId, preview.planRevision);
  const startMs = performance.now() - startStart;
  assert.equal(started.status, 'started');

  const runStart = performance.now();
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const job = service.getStatus(started.jobId);
    if (['completed', 'partial', 'failed', 'cancelled'].includes(job.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const runMs = performance.now() - runStart;
  const heapAfter = process.memoryUsage().heapUsed;
  t.diagnostic(
    `scale=${itemCount} preview=${previewMs.toFixed(1)}ms start=${startMs.toFixed(1)}ms run=${runMs.toFixed(1)}ms `
    + `onUpdateCalls=${calls} lastFinished=${lastFinished} heapDeltaMiB=${heapDeltaMiB(heapBefore, heapAfter)}`,
  );
  assert.equal(service.getStatus(started.jobId).state, 'completed');
  assert.equal(lastFinished, itemCount);
  // Decisao (a) do Watchtower: terminal de item sincrono + intermedios
  // coalescidos => ate 2 entregas/item (running+terminal). Monotonia e
  // terminal final seguem provados acima; cancel-reentrante fica no
  // touch-coalesce. Teto honesto: 2*itemCount+1 (16001 em 8000).
  assert.ok(calls <= 2 * itemCount + 1, `callbacks explodiram: ${calls}`);
  assert.ok(previewMs < 5000 && startMs < 5000, `preview/start explodiu: preview=${previewMs} start=${startMs}`);
  await service.shutdown();
});
