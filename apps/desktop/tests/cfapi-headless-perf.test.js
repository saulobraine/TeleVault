'use strict';
// Performance + bug-hunt synthetics for the headless runtime/planner/jobs:
//  - scaling 1k/5k/13k isolating snapshot-build cost from planner-only cost
//  - planner edge cases: true rename+edit, folder deleted with remote edits,
//    same-mtime/different-size (and vice versa)
//  - 200-job soak proving SyncJobService plan/job/timer cleanup bounds
// Fakes only: no network, no profile disk, no real SyncRoot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Readable } = require('node:stream');

const { IndexStore } = require('../src/index-store');
const { createSyncPlan } = require('../src/cfapi/sync-planner');
const { SyncJobService } = require('../src/cfapi/sync-jobs');
const { createHeadlessRuntimeCore } = require('../src/cfapi/sync-headless-runtime');

const ROOT = 'C:\\SyncRoot';
const SCALES = [1000, 5000, 13000];

// ---------- helpers ----------

function entry(entryPath, overrides = {}) {
  return { path: entryPath, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function probe(probePath, overrides = {}) {
  return { path: probePath, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}

function planItem(plan, itemPath) {
  const found = plan.items.find((candidate) => candidate.path.toLowerCase() === itemPath.toLowerCase());
  assert.ok(found, `missing planned item ${itemPath}`);
  return found;
}

function baseEntry(entryPath, size = 10, mtimeMs = 100) {
  return entry(entryPath, {
    size, mtimeMs,
    localBase: { size, mtimeMs },
    remoteBase: { size, mtimeMs },
  });
}

function medianOf(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function measureMedianMs(run, runs = 3) {
  await run();
  const samples = [];
  for (let index = 0; index < runs; index++) {
    const startedAt = performance.now();
    await run();
    samples.push(performance.now() - startedAt);
  }
  return medianOf(samples);
}

async function measureHeapDeltaMedian(run, runs = 3) {
  await run();
  const samples = [];
  for (let index = 0; index < runs; index++) {
    const before = process.memoryUsage().heapUsed;
    await run();
    samples.push(process.memoryUsage().heapUsed - before);
  }
  return medianOf(samples);
}

function syntheticRel(index) {
  return `folder-${Math.floor(index / 100)}/file-${index}.txt`;
}

function syntheticNodes(count) {
  return Array.from({ length: count }, (_unused, index) => ({
    path: `/${syntheticRel(index)}`,
    type: 'file',
    size: 10,
    mtime: 100,
    fileId: `fid-${index}`,
    parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }],
  }));
}

function fakeTelegramFor(nodes) {
  return {
    async findLatestIndex(knownMsgId) {
      if (knownMsgId === 7) return { msgId: 7, same: true };
      return { msgId: 7, data: { rev: 1, nodes, meta: {} } };
    },
    async backupIndex() { return 999; },
    async disconnect() {},
  };
}

function makeCoreForScale(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-headless-perf-'));
  const nodes = syntheticNodes(count);
  const index = new IndexStore(path.join(dir, 'i.json'));
  index.fromJSON({ rev: 1, nodes, meta: {} });
  const runtime = createHeadlessRuntimeCore({
    syncRoot: process.platform === 'win32' ? ROOT : '/sync-root',
    tempDir: dir,
    masterKey: Buffer.alloc(32, 7),
    index,
    baseJson: { nodes, meta: {} },
    localJson: { nodes: [], meta: {} },
    telegram: fakeTelegramFor(nodes),
    lstat: async () => ({
      isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false,
      dev: 1, ino: 2, size: 0, mtimeMs: 0,
    }),
    scanLocal: async () => nodes.map((node) => ({
      path: node.path.slice(1), abs: node.path, size: 10, mtimeMs: 100,
    })),
    openRegularFile: async () => ({
      stream: new Readable({ read() { this.push(null); } }),
      size: 0,
      verifyUnchanged: async () => true,
    }),
    put: async () => {},
    disposeResources: async () => {},
    allowUploads: true,
    rootIdentity: { dev: 1, ino: 2 },
    log: () => {},
  });
  return { runtime, dir };
}

function plannerOnlySnapshot(count) {
  const rels = Array.from({ length: count }, (_unused, index) => syntheticRel(index));
  return {
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: rels.map((rel) => entry(rel, { fileId: `fid-${rel}`, remoteVersion: 'tok' })),
    localEntries: rels.map((rel) => entry(rel)),
    localIndexEntries: rels.map((rel) => entry(rel, { fileId: `fid-${rel}`, remoteVersion: 'tok' })),
    baseEntries: rels.map((rel) => baseEntry(rel)),
    probes: rels.map((rel) => probe(rel)),
    placeholderCreateAtomic: false,
  };
}

// ---------- edge cases (planner, pure) ----------

test('rename remote + edit local no caminho antigo vira conflict, não ressuscita em silêncio', () => {
  const plan = createSyncPlan({
    syncRootPath: ROOT,
    indexRevision: 7,
    // Remote renamed /old.txt to /new.txt (same fingerprint as base); /old.txt is gone remotely.
    remoteEntries: [entry('new.txt')],
    localEntries: [entry('old.txt', { size: 20, mtimeMs: 200 })],
    baseEntries: [baseEntry('old.txt')],
    probes: [probe('old.txt'), probe('new.txt', { exists: false, isPlaceholder: false })],
  }, { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(planItem(plan, 'old.txt').status, 'conflict');
  assert.equal(planItem(plan, 'old.txt').reason, 'remote-deleted-local-changed');
});

test('remoto apagou e local intacto desde a base não ressuscita o arquivo', () => {
  const plan = createSyncPlan({
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: [],
    localEntries: [entry('gone.txt')],
    baseEntries: [baseEntry('gone.txt')],
    probes: [probe('gone.txt')],
  }, { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(planItem(plan, 'gone.txt').status, 'unchanged');
  assert.equal(planItem(plan, 'gone.txt').reason, 'remote-entry-deleted-local-unchanged');
});

test('pasta deletada localmente com filho editado no remoto vira conflict, não vanished', () => {
  const plan = createSyncPlan({
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: [entry('dir/a.txt', { size: 20, mtimeMs: 200 })],
    localEntries: [],
    baseEntries: [baseEntry('dir/a.txt')],
    probes: [probe('dir/a.txt', { exists: false, isPlaceholder: false })],
  }, { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['dir'] } });

  assert.equal(planItem(plan, 'dir/a.txt').status, 'conflict');
  assert.equal(planItem(plan, 'dir/a.txt').reason, 'remote-changed-local-deleted');
});

test('pasta deletada localmente com filho intacto no remoto continua vanished', () => {
  const plan = createSyncPlan({
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: [entry('dir/a.txt')],
    localEntries: [],
    baseEntries: [baseEntry('dir/a.txt')],
    probes: [probe('dir/a.txt', { exists: false, isPlaceholder: false })],
  }, { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['dir'] } });

  assert.equal(planItem(plan, 'dir/a.txt').status, 'vanished');
});

test('mtime igual com size diferente (e vice-versa) é detectado pelo fingerprint', () => {
  const bySize = createSyncPlan({
    syncRootPath: ROOT, indexRevision: 7,
    remoteEntries: [entry('a.txt')],
    localEntries: [entry('a.txt', { size: 20, mtimeMs: 100 })],
    baseEntries: [baseEntry('a.txt')],
    probes: [probe('a.txt')],
  }, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(planItem(bySize, 'a.txt').status, 'upload-eligible', 'size mudou com mtime igual');

  const byMtime = createSyncPlan({
    syncRootPath: ROOT, indexRevision: 7,
    remoteEntries: [entry('a.txt')],
    localEntries: [entry('a.txt', { size: 10, mtimeMs: 200 })],
    baseEntries: [baseEntry('a.txt')],
    probes: [probe('a.txt')],
  }, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(planItem(byMtime, 'a.txt').status, 'upload-eligible', 'mtime mudou com size igual');

  const remoteOnly = createSyncPlan({
    syncRootPath: ROOT, indexRevision: 7,
    remoteEntries: [entry('a.txt', { size: 99, mtimeMs: 100 })],
    localEntries: [entry('a.txt')],
    baseEntries: [baseEntry('a.txt')],
    probes: [probe('a.txt')],
  }, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(planItem(remoteOnly, 'a.txt').status, 'unchanged', 'mudança só remota não sobe em local-to-cloud');
  assert.equal(planItem(remoteOnly, 'a.txt').reason, 'remote-only-change-not-uploaded-in-this-direction');
});

// ---------- performance: headless snapshot+planner vs planner-only ----------

test('escala headless 1k/5k/13k: custo do snapshot isolado do planner', async (t) => {
  const rows = [];
  for (const scale of SCALES) {
    const plannerSnapshot = plannerOnlySnapshot(scale);
    const plannerMs = await measureMedianMs(async () => {
      createSyncPlan(plannerSnapshot, { direction: 'local-to-cloud', scope: { kind: 'all' } });
    });

    const { runtime, dir } = makeCoreForScale(scale);
    try {
      const dryRun = await runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } });
      assert.equal(dryRun.items.length, scale);
      const coreDryRunMs = await measureMedianMs(
        () => runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      );
      const corePreviewMs = await measureMedianMs(
        () => runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      );
      const heapDelta = await measureHeapDeltaMedian(
        () => runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      );
      const snapshotBuildMs = Math.max(0, coreDryRunMs - plannerMs);
      rows.push({ scale, plannerMs, coreDryRunMs, corePreviewMs, snapshotBuildMs, heapDelta });
      t.diagnostic(
        `scale=${scale} plannerOnly=${plannerMs.toFixed(1)}ms headlessDryRun=${coreDryRunMs.toFixed(1)}ms `
        + `snapshotBuild~${snapshotBuildMs.toFixed(1)}ms headlessPreview=${corePreviewMs.toFixed(1)}ms `
        + `heapDeltaMedian=${(heapDelta / 1048576).toFixed(1)}MiB`,
      );
    } finally {
      await runtime.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const [smallest, , largest] = rows;
  assert.ok(largest.coreDryRunMs < 5000, `13k headless dry-run exploded: ${largest.coreDryRunMs}ms`);
  assert.ok(
    largest.coreDryRunMs <= smallest.coreDryRunMs * 50 + 1000,
    `headless dry-run scaling blew up: 1k=${smallest.coreDryRunMs}ms 13k=${largest.coreDryRunMs}ms`,
  );
  assert.ok(
    largest.heapDelta < 256 * 1024 * 1024,
    `13k headless dry-run heap delta too large: ${largest.heapDelta}`,
  );
});

// ---------- soak: 200 sequential jobs ----------

test('soak: 200 jobs sequenciais não vazam planos, jobs nem timers', async (t) => {
  const snapshot = {
    syncRootPath: ROOT,
    indexRevision: 3,
    remoteEntries: [],
    localEntries: [entry('a.txt')],
    localIndexEntries: [],
    baseEntries: [],
    probes: [probe('a.txt')],
    placeholderCreateAtomic: false,
  };
  const jobs = new SyncJobService({
    getSnapshot: async () => snapshot,
    uploadLocal: async () => ({ ok: true }),
    getPlaceholder: async (relativePath) => probe(relativePath),
    hydratePlaceholder: async () => { throw new Error('must not hydrate'); },
  });
  const timerCount = () => process._getActiveHandles()
    .filter((handle) => handle.constructor && handle.constructor.name === 'Timeout').length;
  const heapBefore = process.memoryUsage().heapUsed;
  const timersBefore = timerCount();
  try {
    for (let iteration = 0; iteration < 200; iteration++) {
      const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
      assert.equal(preview.status, 'ready');
      const started = await jobs.start(preview.planId, preview.planRevision);
      assert.equal(started.status, 'started', `iteration ${iteration}: ${JSON.stringify(started)}`);
      let job = null;
      for (let attempt = 0; attempt < 200; attempt++) {
        job = jobs.getStatus(started.jobId);
        if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.equal(job.state, 'completed', `iteration ${iteration}: ${JSON.stringify(job && job.items)}`);
    }
    // Let the 150ms progress-race timers from the last dispatches fire out.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const plansRetained = jobs._plans.size;
    const jobsRetained = jobs._jobs.size;
    const timersAfter = timerCount();
    const heapDelta = process.memoryUsage().heapUsed - heapBefore;
    t.diagnostic(
      `soak200 plansRetained=${plansRetained} jobsRetained=${jobsRetained} `
      + `timersBefore=${timersBefore} timersAfter=${timersAfter} heapDelta=${(heapDelta / 1048576).toFixed(1)}MiB`,
    );
    assert.ok(plansRetained <= 32, `plans map must stay trimmed, got ${plansRetained}`);
    assert.ok(jobsRetained <= 32, `jobs map must stay trimmed, got ${jobsRetained}`);
    assert.ok(timersAfter <= timersBefore + 4, `timer handles leaked: before=${timersBefore} after=${timersAfter}`);
    assert.ok(heapDelta < 64 * 1024 * 1024, `heap grew too much across 200 jobs: ${heapDelta}`);
  } finally {
    await jobs.shutdown();
  }
});
