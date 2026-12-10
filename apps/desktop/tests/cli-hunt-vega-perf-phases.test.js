'use strict';
// Phase-split perf hunt: preview vs start vs run for 2000/8000 synthetic items.
// In-memory fakes only.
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

function makeService(itemCount) {
  const snapshot = syntheticSnapshot(itemCount);
  return new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal() { return { ok: true }; },
    async getPlaceholder(path) { return ordinaryProbe(path); },
    async materializePlaceholder() { assert.fail('no materialize'); },
    async hydratePlaceholder() { assert.fail('no hydrate'); },
  });
}

async function measurePhases(itemCount) {
  const service = makeService(itemCount);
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
  assert.equal(service.getStatus(started.jobId).state, 'completed');
  await service.shutdown();
  return { previewMs, startMs, runMs };
}

test('perf phases: preview/start/run separados em 2000 e 8000', async (t) => {
  for (const scale of [2000, 8000]) {
    const phases = await measurePhases(scale);
    t.diagnostic(
      `scale=${scale} preview=${phases.previewMs.toFixed(1)}ms start=${phases.startMs.toFixed(1)}ms run=${phases.runMs.toFixed(1)}ms`,
    );
  }
});
