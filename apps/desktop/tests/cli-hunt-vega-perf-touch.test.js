'use strict';
// Perf guard (Vega hunt): start() revalidation must stay near-linear at 8000
// synthetic items, and _touch must not build an O(items) snapshot when no
// onUpdate listener is registered. CPU profile named pathInScope (scope index
// fix in sync-planner) as the start() bottleneck: start 13783ms -> 251ms.
// In-memory fakes only; no disk, network or profile access.
const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function ordinaryProbe(path) {
  return { path, exists: true, isPlaceholder: false, hydrated: true };
}

function syntheticSnapshot(itemCount) {
  const remoteEntries = [];
  const localEntries = [];
  const baseEntries = [];
  const probes = [];
  for (let index = 0; index < itemCount; index += 1) {
    const path = `folder-${Math.floor(index / 100)}/file-${index}.txt`;
    remoteEntries.push(entry(path));
    localEntries.push(entry(path, { size: 20, mtimeMs: 200 }));
    baseEntries.push(entry(path));
    probes.push(ordinaryProbe(path));
  }
  return { syncRootPath: ROOT, indexRevision: 4, remoteEntries, localEntries, baseEntries, probes };
}

async function runOnce(itemCount, withListener) {
  const snapshot = syntheticSnapshot(itemCount);
  const uploads = [];
  const counters = { calls: 0, lastFinished: -1, monotonic: true };
  const service = new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal(path) { uploads.push(path); return { ok: true }; },
    async getPlaceholder(path) { return ordinaryProbe(path); },
    async materializePlaceholder() { assert.fail('upload direction must not materialize'); },
    async hydratePlaceholder() { assert.fail('upload direction must not hydrate'); },
    ...(withListener ? { onUpdate(snap) {
      counters.calls += 1;
      if (snap.finishedItems < counters.lastFinished) counters.monotonic = false;
      counters.lastFinished = snap.finishedItems;
    } } : {}),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const startedAt = performance.now();
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const job = service.getStatus(started.jobId);
    if (['completed', 'partial', 'failed', 'cancelled'].includes(job.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const elapsedMs = performance.now() - startedAt;
  const job = service.getStatus(started.jobId);
  assert.equal(job.state, 'completed');
  assert.equal(uploads.length, itemCount);
  await service.shutdown();
  return { elapsedMs, ...counters };
}

test('perf touch: 2000 itens sem onUpdate termina em tempo linear-ish', async (t) => {
  const { elapsedMs } = await runOnce(2000, false);
  t.diagnostic(`scale=2000 noListener=${elapsedMs.toFixed(1)}ms`);
  assert.ok(elapsedMs < 20000, `2000 sem listener estourou: ${elapsedMs}ms`);
});

test('perf touch: 8000 itens sem onUpdate nao explode', async (t) => {
  const withoutListener = await runOnce(8000, false);
  const withListener = await runOnce(8000, true);
  t.diagnostic(
    `scale=8000 noListener=${withoutListener.elapsedMs.toFixed(1)}ms withListener=${withListener.elapsedMs.toFixed(1)}ms `
    + `withListenerCalls=${withListener.calls} monotonic=${withListener.monotonic}`,
  );
  // Regression pin: pre-fix start() alone took 13.8s at 8000 (pathInScope O(n^2)).
  assert.ok(withoutListener.elapsedMs < 5000, `8000 sem listener estourou: ${withoutListener.elapsedMs}ms`);
  // Decisao (a) do Watchtower: teto honesto 2*itemCount+1 com a semantica
  // aprovada (terminal de item sincrono + intermedios coalescidos).
  // Monotonia por job e terminal final provados; cancel-reentrante fica no
  // touch-coalesce — este pin nao afrouxa esse contrato.
  assert.ok(withListener.calls <= 2 * 8000 + 1, `callbacks explodiram: ${withListener.calls}`);
  assert.equal(withListener.monotonic, true, 'ordem de snapshots regrediu');
  assert.equal(withListener.lastFinished, 8000);
});
