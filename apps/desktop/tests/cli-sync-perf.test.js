'use strict';
// Synthetic-scale performance characterization for SyncCore: in-memory fakes
// only (no network, no profile disk). Wall-clock medians and heapUsed deltas
// are reported via t.diagnostic; assertions use generous ceilings so the
// suite stays stable on loaded machines while still catching blow-ups.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createSyncCore, SyncCoreBlockedError } = require('../src/cli/sync-core');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';
const SCALES = [1000, 5000, 13000];
const RENAME_EDIT_COUNT = 25;
const DELETE_EDIT_COUNT = 25;
const DIVERGENT_FOLDER_COUNT = 100;
const CLUSTER_ITEM_COUNT = RENAME_EDIT_COUNT + DELETE_EDIT_COUNT + DIVERGENT_FOLDER_COUNT;
const TOTAL_CONFLICT_COUNT = RENAME_EDIT_COUNT + DIVERGENT_FOLDER_COUNT;

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function ordinaryProbe(path) {
  return { path, exists: true, isPlaceholder: false, hydrated: true };
}

function syntheticPath(index) {
  return `folder-${Math.floor(index / 100)}/file-${index}.txt`;
}

/**
 * Synthetic vault snapshot with the real vault's order of magnitude: most
 * files unchanged, every tenth locally changed (upload-eligible), plus fixed
 * conflict clusters (rename+edit, delete+edit child, divergent folder).
 */
function syntheticSnapshot(itemCount) {
  const remoteEntries = [];
  const localEntries = [];
  const baseEntries = [];
  const probes = [];
  const addTriple = (path, remote, local) => {
    remoteEntries.push(remote);
    localEntries.push(local);
    baseEntries.push(entry(path));
    probes.push(ordinaryProbe(path));
  };
  for (let index = 0; index < itemCount; index++) {
    const path = syntheticPath(index);
    if (index % 10 === 0) addTriple(path, entry(path), entry(path, { size: 20, mtimeMs: 200 }));
    else addTriple(path, entry(path), entry(path));
  }
  for (let index = 0; index < RENAME_EDIT_COUNT; index++) {
    const path = `rename-edit/file-${index}.txt`;
    addTriple(path, entry(path, { size: 20, mtimeMs: 200 }), entry(path, { size: 30, mtimeMs: 300 }));
  }
  for (let index = 0; index < DELETE_EDIT_COUNT; index++) {
    const path = `delete-edit/file-${index}.txt`;
    addTriple(path, entry(path, { exists: false }), entry(path, { size: 30, mtimeMs: 300 }));
  }
  for (let index = 0; index < DIVERGENT_FOLDER_COUNT; index++) {
    const path = `divergent/file-${index}.txt`;
    addTriple(path, entry(path, { size: 20, mtimeMs: 200 }), entry(path, { size: 30, mtimeMs: 300 }));
  }
  return {
    syncRootPath: ROOT, indexRevision: 4, remoteEntries, localEntries, baseEntries, probes,
  };
}

function makeCore(runtime) {
  return createSyncCore({ runtime, probeRootSafety: async () => 'safe-local' });
}

/** Real SyncJobService (real planner) over fake adapters; uploads are recorded, never executed. */
function makeServiceBackedCore(snapshot) {
  const uploads = [];
  const service = new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal(path) { uploads.push(path); return { ok: true }; },
    async getPlaceholder(path) { return ordinaryProbe(path); },
    async materializePlaceholder() { assert.fail('upload direction must not materialize'); },
    async hydratePlaceholder() { assert.fail('upload direction must not hydrate'); },
  });
  const runtime = {
    syncRootPath: ROOT,
    previewDryRun: (request) => service.previewDryRun(request),
    preview: (request) => service.preview(request),
    start: (planId, planRevision) => service.start(planId, planRevision),
    getStatus: (jobId) => service.getStatus(jobId),
    cancel: (jobId) => service.cancel(jobId),
    currentRemoteVersion: async () => snapshot.indexRevision,
    close: () => service.shutdown(),
  };
  return { core: makeCore(runtime), uploads };
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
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

async function measureWithSetupMedianMs(setup, timedRun, runs = 3) {
  await timedRun(await setup());
  const samples = [];
  for (let index = 0; index < runs; index++) {
    const context = await setup();
    const startedAt = performance.now();
    await timedRun(context);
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

async function waitFor(predicate, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

function byPrefix(items, prefix) {
  return items.filter((item) => item.path.startsWith(prefix));
}

/** O(n)-prebuilt fake runtime: isolates SyncCore overhead from planner/service work. */
function makeScalingFakeRuntime(itemCount) {
  const planItems = Array.from({ length: itemCount }, (_unused, index) => ({
    path: syntheticPath(index),
    type: 'file',
    status: index % 10 === 0 ? 'upload-eligible' : 'unchanged',
    reason: 'synthetic',
    size: 10,
    snapshot: {
      remoteFingerprint: 'remote-fingerprint', remoteVersion: 'remote-v4',
      localIndexVersion: 'local-v4', localFingerprint: 'local-fingerprint',
      baseFingerprint: 'base-fingerprint', probe: 'exists=1;placeholder=0',
    },
  }));
  const plan = {
    version: 1, direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: false,
    syncRootPath: ROOT, indexRevision: 4, placeholderCreateAtomic: false,
    scopeFingerprint: 'synthetic', scopeMembers: [], items: planItems,
  };
  const jobItems = planItems.map((item) => ({
    path: item.path, direction: 'local-to-cloud', planStatus: item.status,
    state: item.status === 'upload-eligible' ? 'done' : 'unchanged',
    reason: item.reason, attempts: 1, bytesDone: 0, bytesTotal: 10,
  }));
  const jobSnapshot = {
    jobId: 'job-synthetic', planId: 'plan-synthetic', planRevision: 1,
    direction: 'local-to-cloud', scope: { kind: 'all' }, state: 'completed',
    createdAt: 0, updatedAt: 0, currentPath: null,
    totalItems: jobItems.length, finishedItems: jobItems.length,
    bytesDone: 0, bytesTotal: 0, stalePaths: [], items: jobItems,
  };
  let sequence = 0;
  return {
    syncRootPath: ROOT,
    async previewDryRun() {
      return { status: 'ready', items: planItems.map(({ path, status, reason }) => ({ path, status, reason })) };
    },
    async preview() {
      sequence++;
      const eligible = planItems.filter((item) => item.status === 'upload-eligible');
      return {
        status: 'ready', planId: `plan-${sequence}`, planRevision: sequence,
        expiresAt: Date.now() + 600000, direction: 'local-to-cloud', scope: { kind: 'all' },
        hydrate: false, eligibleItems: eligible.length,
        eligibleBytes: eligible.reduce((sum, item) => sum + item.size, 0), plan,
      };
    },
    async start() { return { status: 'started', jobId: 'job-synthetic' }; },
    getStatus() { return jobSnapshot; },
    cancel() { return jobSnapshot; },
    async currentRemoteVersion() { return 4; },
    async finalize() { return { status: 'no-uploads' }; },
    async close() {},
  };
}

test('escala planner+core: previewDryRun/preview de 1k/5k/13k sem explosão superlinear', async (t) => {
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };
  const rows = [];
  for (const scale of SCALES) {
    const snapshot = syntheticSnapshot(scale);
    const { core } = makeServiceBackedCore(snapshot);

    const dryRun = await core.previewDryRun(input);
    assert.equal(dryRun.items.length, scale + CLUSTER_ITEM_COUNT);
    assert.equal(dryRun.conflicts.length, TOTAL_CONFLICT_COUNT);
    assert.equal(byPrefix(dryRun.items, 'rename-edit/').every((item) => item.status === 'conflict'), true);
    assert.equal(byPrefix(dryRun.items, 'divergent/').length, DIVERGENT_FOLDER_COUNT);

    const dryRunMs = await measureMedianMs(() => core.previewDryRun(input));
    const dryRunHeapDelta = await measureHeapDeltaMedian(() => core.previewDryRun(input));
    const previewMs = await measureMedianMs(async () => {
      const fresh = makeServiceBackedCore(snapshot).core;
      await fresh.preview(input);
    });
    rows.push({ scale, dryRunMs, previewMs, dryRunHeapDelta });
    t.diagnostic(
      `scale=${scale} plannerDryRun=${dryRunMs.toFixed(1)}ms plannerPreview=${previewMs.toFixed(1)}ms `
      + `heapDeltaMedian=${(dryRunHeapDelta / 1048576).toFixed(1)}MiB items=${dryRun.items.length}`,
    );
    await core.close();
  }

  const [smallest, , largest] = rows;
  assert.ok(largest.dryRunMs < 5000, `13k previewDryRun exploded: ${largest.dryRunMs}ms`);
  assert.ok(
    largest.dryRunMs <= smallest.dryRunMs * 50 + 1000,
    `previewDryRun scaling blew up: 1k=${smallest.dryRunMs}ms 13k=${largest.dryRunMs}ms`,
  );
  assert.ok(
    largest.dryRunHeapDelta < 256 * 1024 * 1024,
    `13k previewDryRun heap delta too large: ${largest.dryRunHeapDelta}`,
  );
});

test('escala core puro: preview/start/status/cancel e serialização de 1k/5k/13k', async (t) => {
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };
  const rows = [];
  for (const scale of SCALES) {
    const runtime = makeScalingFakeRuntime(scale);
    const core = makeCore(runtime);

    const dryRunMs = await measureMedianMs(() => core.previewDryRun(input));
    const previewMs = await measureMedianMs(async () => {
      await makeCore(runtime).preview(input);
    });
    const startMs = await measureWithSetupMedianMs(
      async () => {
        const freshCore = makeCore(runtime);
        const preview = await freshCore.preview(input);
        return { freshCore, preview };
      },
      async ({ freshCore, preview }) => { await freshCore.start(preview.planId, preview.planRevision); },
    );
    const statusMs = await measureMedianMs(async () => { core.status('job-synthetic'); });
    const cancelMs = await measureMedianMs(async () => { core.cancel('job-synthetic'); });

    const previewResult = await makeCore(runtime).preview(input);
    const serializedPreview = await measureMedianMs(async () => JSON.stringify(previewResult));
    const previewBytes = JSON.stringify(previewResult).length;
    const jobSnapshot = core.status('job-synthetic');
    const serializedStatusMs = await measureMedianMs(async () => JSON.stringify(jobSnapshot));
    const statusBytes = JSON.stringify(jobSnapshot).length;

    rows.push({ scale, dryRunMs, previewMs, startMs, statusMs, cancelMs });
    t.diagnostic(
      `scale=${scale} coreDryRun=${dryRunMs.toFixed(2)}ms corePreview=${previewMs.toFixed(2)}ms `
      + `coreStart=${startMs.toFixed(2)}ms status=${statusMs.toFixed(2)}ms cancel=${cancelMs.toFixed(2)}ms `
      + `jsonPreview=${serializedPreview.toFixed(1)}ms/${previewBytes}B jsonStatus=${serializedStatusMs.toFixed(1)}ms/${statusBytes}B`,
    );
    assert.ok(previewBytes > scale * 50, 'serialized preview should carry the full plan');
    await core.close();
  }

  const [smallest, , largest] = rows;
  for (const phase of ['dryRunMs', 'previewMs', 'startMs']) {
    assert.ok(
      largest[phase] <= smallest[phase] * 60 + 500,
      `${phase} scaling blew up: 1k=${smallest[phase]}ms 13k=${largest[phase]}ms`,
    );
    assert.ok(largest[phase] < 2000, `${phase} at 13k exploded: ${largest[phase]}ms`);
  }
});

test('matriz de conflitos em 13k: rename+edit, delete+edit e pasta divergente visíveis e inelegíveis', async () => {
  const scale = 13000;
  const snapshot = syntheticSnapshot(scale);
  const { core } = makeServiceBackedCore(snapshot);
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };

  const dryRun = await core.previewDryRun(input);
  const renameEdit = byPrefix(dryRun.items, 'rename-edit/');
  const deleteEdit = byPrefix(dryRun.items, 'delete-edit/');
  const divergent = byPrefix(dryRun.items, 'divergent/');
  assert.equal(renameEdit.length, RENAME_EDIT_COUNT);
  assert.equal(deleteEdit.length, DELETE_EDIT_COUNT);
  assert.equal(divergent.length, DIVERGENT_FOLDER_COUNT);
  assert.ok(renameEdit.every((item) => item.status === 'conflict' && item.reason === 'both-sides-changed-from-base'));
  assert.ok(deleteEdit.every((item) => item.status === 'vanished' && item.reason === 'remote-entry-missing-at-snapshot'));
  assert.ok(divergent.every((item) => item.status === 'conflict'));
  assert.equal(dryRun.conflicts.length, TOTAL_CONFLICT_COUNT);

  const eligiblePaths = new Set(
    dryRun.items
      .filter((item) => ['upload-eligible', 'download-placeholder-eligible'].includes(item.status))
      .map((item) => item.path),
  );
  const clusterPaths = [...renameEdit, ...deleteEdit, ...divergent].map((item) => item.path);
  assert.ok(clusterPaths.every((path) => !eligiblePaths.has(path)), 'nenhum item da matriz pode ser elegível');

  const preview = await core.preview(input);
  assert.equal(preview.conflicts.length, TOTAL_CONFLICT_COUNT);
  assert.equal(preview.eligibleItems, scale / 10);
  await core.close();
});

test('execução em 5k com matriz de conflitos: cluster nunca despacha e o job termina partial visível', async (t) => {
  const scale = 5000;
  const snapshot = syntheticSnapshot(scale);
  const { core, uploads } = makeServiceBackedCore(snapshot);
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };

  const preview = await core.preview(input);
  assert.equal(preview.eligibleItems, scale / 10);
  const startedAt = performance.now();
  const started = await core.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  const reachedTerminal = await waitFor(() => {
    const snapshotNow = core.status(started.jobId);
    return ['completed', 'partial', 'failed', 'cancelled'].includes(snapshotNow.state);
  });
  const executionMs = performance.now() - startedAt;
  assert.equal(reachedTerminal, true);
  const job = core.status(started.jobId);
  t.diagnostic(
    `scale=${scale} execution=${executionMs.toFixed(1)}ms uploads=${uploads.length} state=${job.state}`,
  );

  assert.equal(job.state, 'partial', 'conflitos visíveis impedem completed silencioso');
  assert.equal(uploads.length, scale / 10);
  const clusterPrefixes = ['rename-edit/', 'delete-edit/', 'divergent/'];
  assert.ok(
    uploads.every((path) => !clusterPrefixes.some((prefix) => path.startsWith(prefix))),
    'nenhum caminho da matriz de conflitos pode ser enviado',
  );
  assert.ok(byPrefix(job.items, 'rename-edit/').every((item) => item.state === 'conflict'));
  assert.ok(byPrefix(job.items, 'delete-edit/').every((item) => item.state === 'vanished'));
  assert.ok(byPrefix(job.items, 'divergent/').every((item) => item.state === 'conflict'));
  assert.equal(job.items.filter((item) => item.state === 'done').length, scale / 10);
  await core.close();
});

function makeTinyFakeRuntime() {
  let sequence = 0;
  const emptyPlan = {
    version: 1, direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: false,
    syncRootPath: ROOT, indexRevision: 4, placeholderCreateAtomic: false,
    scopeFingerprint: 'empty', scopeMembers: [], items: [],
  };
  return {
    syncRootPath: ROOT,
    async previewDryRun() { return { status: 'ready', items: [] }; },
    async preview() {
      sequence++;
      return {
        status: 'ready', planId: `plan-${sequence}`, planRevision: sequence,
        expiresAt: Date.now() + 600000, direction: 'local-to-cloud', scope: { kind: 'all' },
        hydrate: false, eligibleItems: 0, eligibleBytes: 0, plan: emptyPlan,
      };
    },
    async start() { return { status: 'started', jobId: 'job-tiny' }; },
    getStatus() { return null; },
    cancel() { return null; },
    async currentRemoteVersion() { return 4; },
    async close() {},
  };
}

test('preview repetido não retém planos sem limite: o plano mais antigo é esquecido', async () => {
  const core = makeCore(makeTinyFakeRuntime());
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };
  const previews = [];
  for (let index = 0; index < 40; index++) previews.push(await core.preview(input));

  await assert.rejects(
    core.start(previews[0].planId, previews[0].planRevision),
    (error) => error instanceof SyncCoreBlockedError && error.code === 'preview-expired-or-unknown',
  );
  const started = await core.start(previews[39].planId, previews[39].planRevision);
  assert.equal(started.status, 'started');
});

test('retenção+clone do plano em preview executável a 13k contra dry-run', async (t) => {
  const scale = 13000;
  const snapshot = syntheticSnapshot(scale);
  const input = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };
  const { core } = makeServiceBackedCore(snapshot);

  const dryRunMs = await measureMedianMs(() => core.previewDryRun(input));
  const previewMs = await measureMedianMs(async () => {
    await makeServiceBackedCore(snapshot).core.preview(input);
  });

  const previewResult = await makeServiceBackedCore(snapshot).core.preview(input);
  const cloneMs = await measureMedianMs(async () => structuredClone(previewResult.plan));
  const cloneHeapDelta = await measureHeapDeltaMedian(async () => structuredClone(previewResult.plan));

  let retainedPreview = null;
  const retainHeapDelta = await measureHeapDeltaMedian(async () => {
    retainedPreview = await makeServiceBackedCore(snapshot).core.preview(input);
  });
  retainedPreview = null;

  const retentionOverDryRunMs = previewMs - dryRunMs;
  t.diagnostic(
    `scale=${scale} dryRun=${dryRunMs.toFixed(1)}ms preview=${previewMs.toFixed(1)}ms `
    + `deltaPreviewMinusDry=${retentionOverDryRunMs.toFixed(1)}ms structuredClonePlan=${cloneMs.toFixed(1)}ms `
    + `cloneHeapDelta=${(cloneHeapDelta / 1048576).toFixed(1)}MiB retainPreviewHeapDelta=${(retainHeapDelta / 1048576).toFixed(1)}MiB`,
  );
  assert.ok(retentionOverDryRunMs < 1000, `preview executável estourou o dry-run em ${retentionOverDryRunMs}ms`);
  assert.ok(cloneMs < 2000, `structuredClone do plano a 13k explodiu: ${cloneMs}ms`);
  await core.close();
});
