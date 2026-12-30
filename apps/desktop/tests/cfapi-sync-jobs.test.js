'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';
function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}
function probe(path, overrides = {}) {
  return { path, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}
function snapshot(overrides = {}) {
  return { syncRootPath: ROOT, indexRevision: 4, remoteEntries: [], localEntries: [], baseEntries: [], probes: [], ...overrides };
}
async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}
function getItem(job, relPath) {
  const found = job?.items.find((candidate) => candidate.path.toLowerCase() === relPath.toLowerCase());
  assert.ok(found, `missing job item ${relPath}`);
  return found;
}

test('preview/start/status routes selected ordinary local file to lifecycle adapter and reports bytes', async () => {
  const localSnapshot = snapshot({ localEntries: [entry('new.txt')], probes: [probe('new.txt')] });
  const uploads = [];
  const service = new SyncJobService({
    async getSnapshot() { return localSnapshot; },
    async uploadLocal(path, kind) { uploads.push([path, kind]); return { ok: true }; },
    async getPlaceholder(path) { return localSnapshot.probes.find((item) => item.path === path) || null; },
    async materializePlaceholder() { assert.fail('local upload must not create a placeholder'); },
    async hydratePlaceholder() { assert.fail('local upload must not hydrate'); },
    newId: (() => { let id = 0; return () => `job-${++id}`; })(),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/new.txt'] } });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.planRevision, 1);
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  const job = service.getStatus(started.jobId);
  assert.deepEqual(uploads, [['new.txt', 'create']]);
  assert.equal(getItem(job, 'new.txt').state, 'done');
  assert.equal(job.bytesDone, 10);
  assert.equal(job.bytesTotal, 10);
});

test('dry-run returns only relative path classifications and never allocates or executes a job', async () => {
  let uploads = 0;
  let hydrations = 0;
  let materializations = 0;
  let placeholderReads = 0;
  let updates = 0;
  const service = new SyncJobService({
    async getSnapshot(_request, dryRun) {
      assert.equal(dryRun, true, 'dry-run must select the read-only snapshot adapter');
      return snapshot({
        localEntries: [entry('send.txt'), entry('uncertain.txt', { metadataKnown: false })],
        probes: [probe('send.txt'), { path: 'uncertain.txt' }],
      });
    },
    async uploadLocal() { uploads++; return { ok: true }; },
    async getPlaceholder() { placeholderReads++; return null; },
    async materializePlaceholder() { materializations++; },
    async hydratePlaceholder() { hydrations++; },
    onUpdate() { updates++; },
  });

  const dryRun = await service.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(dryRun.status, 'ready');
  assert.deepEqual(dryRun.items.map(({ path, status }) => [path, status]), [
    ['send.txt', 'upload-eligible'],
    ['uncertain.txt', 'skipped-unknown'],
  ]);
  assert.ok(dryRun.items.every((item) => item.path && typeof item.reason === 'string'));
  assert.deepEqual(Object.keys(dryRun).sort(), ['items', 'status']);
  assert.ok(dryRun.items.every((item) => Object.keys(item).sort().join(',') === 'path,reason,status'));
  assert.equal((await service.start('dry-run-has-no-plan', 1)).status, 'failed');
  assert.equal(uploads, 0);
  assert.equal(hydrations, 0);
  assert.equal(materializations, 0);
  assert.equal(placeholderReads, 0, 'unknown probes must not trigger follow-up metadata or content reads');
  assert.equal(updates, 0, 'dry-run must not emit job progress');
});

test('local upload attempts a bounded normal-lifecycle retry and exposes retrying progress', async () => {
  const updates = [];
  let uploadCalls = 0;
  let retryCalls = 0;
  const service = new SyncJobService({
    async getSnapshot() { return snapshot({ localEntries: [entry('retry.txt')], probes: [probe('retry.txt')] }); },
    async uploadLocal() { uploadCalls++; return { ok: false, error: 'upload-retry-pending' }; },
    hasPendingLocalUpload: () => true,
    async retryLocalUpload() { retryCalls++; return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
    onUpdate: (job) => updates.push(job.items.find((item) => item.path === 'retry.txt')?.state),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  const job = service.getStatus(started.jobId);
  assert.equal(uploadCalls, 1);
  assert.equal(retryCalls, 1);
  assert.equal(getItem(job, 'retry.txt').state, 'done');
  assert.equal(getItem(job, 'retry.txt').attempts, 2);
  assert.ok(updates.includes('retrying'));
});

test('cloud-to-local creates metadata placeholder without bytes unless hydrate was explicit', async () => {
  let currentProbe = probe('remote.bin', { exists: false, isPlaceholder: false, hydrated: false, parentChainKnown: true });
  let materialized = 0;
  let hydrated = 0;
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshot({ remoteEntries: [entry('remote.bin')], localEntries: [], probes: [currentProbe], placeholderCreateAtomic: true });
    },
    async uploadLocal() { assert.fail('cloud download must not upload'); return { ok: false }; },
    async getPlaceholder() { return currentProbe; },
    async materializePlaceholder() {
      materialized++;
      currentProbe = probe('remote.bin', { isPlaceholder: true, hydrated: false, parentChainKnown: true });
    },
    async hydratePlaceholder() { hydrated++; },
  });
  const preview = await service.preview({ direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['remote.bin'] } });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.eligibleItems, 1);
  assert.equal(preview.eligibleBytes, 0);
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  const job = service.getStatus(started.jobId);
  assert.equal(materialized, 1);
  assert.equal(hydrated, 0);
  assert.equal(getItem(job, 'remote.bin').state, 'placeholder-created');
  assert.equal(job.bytesTotal, 0);
});

test('remote-only item is skipped without atomic no-overwrite placeholder creation support', async () => {
  let materializeCalls = 0;
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshot({
        remoteEntries: [entry('blocked.bin')],
        localEntries: [],
        probes: [probe('blocked.bin', { exists: false, isPlaceholder: false, hydrated: false, parentChainKnown: true })],
        placeholderCreateAtomic: false,
      });
    },
    async uploadLocal() { return { ok: false }; },
    async getPlaceholder(path) { return probe(path, { exists: false, isPlaceholder: false, hydrated: false }); },
    async materializePlaceholder() { materializeCalls++; },
    async hydratePlaceholder() { assert.fail('unsupported absent-path item must not hydrate'); },
  });
  const preview = await service.preview({ direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });
  assert.equal(preview.eligibleItems, 0);
  assert.equal(preview.plan.items[0].status, 'skipped-unknown');
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'partial'));
  assert.equal(getItem(service.getStatus(started.jobId), 'blocked.bin').state, 'skipped-unknown');
  assert.equal(materializeCalls, 0);
});

test('explicit cloud hydration reports per-item bytes and verifies completion', async () => {
  let hydrated = false;
  let releaseHydration;
  const gate = new Promise((resolve) => { releaseHydration = resolve; });
  let service;
  const currentProbe = () => probe('cached.bin', { isPlaceholder: true, hydrated });
  service = new SyncJobService({
    async getSnapshot() {
      return snapshot({
        remoteEntries: [entry('cached.bin')],
        localEntries: [entry('cached.bin')],
        probes: [currentProbe()],
      });
    },
    async uploadLocal() { assert.fail('cloud download must not upload'); return { ok: false }; },
    async getPlaceholder() { return currentProbe(); },
    async materializePlaceholder() { assert.fail('existing placeholder needs no materialization'); },
    async hydratePlaceholder() { await gate; hydrated = true; },
  });
  const preview = await service.preview({ direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['cached.bin'] }, hydrate: true });
  assert.equal(preview.eligibleBytes, 10);
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).currentPath === 'cached.bin'));
  service.reportHydrationProgress('cached.bin', 4, 10);
  assert.equal(getItem(service.getStatus(started.jobId), 'cached.bin').bytesDone, 4);
  releaseHydration();
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  const job = service.getStatus(started.jobId);
  assert.equal(getItem(job, 'cached.bin').state, 'done');
  assert.equal(job.bytesDone, 10);
});

test('ordinary local cloud-to-local divergence blocks the scope before creating a job', async () => {
  let materializeCalls = 0;
  let hydrateCalls = 0;
  let snapshotCalls = 0;
  const service = new SyncJobService({
    async getSnapshot() {
      snapshotCalls++;
      return snapshot({
        remoteEntries: [entry('ordinary.txt', { size: 50, mtimeMs: 500 })],
        localEntries: [entry('ordinary.txt')],
        probes: [probe('ordinary.txt', { isPlaceholder: false })],
      });
    },
    async uploadLocal() { return { ok: false }; },
    async getPlaceholder(path) { return probe(path, { isPlaceholder: false }); },
    async materializePlaceholder() { materializeCalls++; },
    async hydratePlaceholder() { hydrateCalls++; },
  });
  const preview = await service.preview({ direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });
  assert.equal(preview.blockedByConflicts, true);
  assert.equal(preview.eligibleItems, 0);
  const snapshotsAfterPreview = snapshotCalls;
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'failed');
  assert.equal(started.error, 'scope-blocked-by-conflicts');
  assert.deepEqual(started.stalePaths, ['ordinary.txt']);
  assert.equal(snapshotCalls, snapshotsAfterPreview, 'blocked plan is rejected before re-snapshot/job creation');
  assert.equal(materializeCalls, 0);
  assert.equal(hydrateCalls, 0);
});

test('D1 conflict in a mixed plan blocks eligible uploads for the entire scope', async () => {
  const uploads = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshot({
        remoteEntries: [entry('conflict.txt', { size: 50, mtimeMs: 500 })],
        localEntries: [entry('conflict.txt'), entry('new.txt')],
        probes: [probe('conflict.txt'), probe('new.txt')],
      });
    },
    async uploadLocal(path) { uploads.push(path); return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.plan.items.find((item) => item.path === 'conflict.txt')?.status, 'conflict');
  assert.equal(preview.plan.items.find((item) => item.path === 'new.txt')?.status, 'upload-eligible');
  assert.equal(preview.eligibleItems, 1, 'preview still reports eligible items for transparency');
  assert.equal(preview.blockedByConflicts, true);
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'failed');
  assert.equal(started.error, 'scope-blocked-by-conflicts');
  assert.deepEqual(uploads, [], 'no eligible item may publish while any scope conflict remains');
});

test('local-to-cloud revalidates each item before dispatch so mid-job remote edits become conflicts', async () => {
  let currentRemote = [entry('a.txt'), entry('b.txt')];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const uploads = [];
  const expectedVersions = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshot({
        remoteEntries: currentRemote,
        localEntries: [entry('a.txt', { size: 20, mtimeMs: 200 }), entry('b.txt', { size: 20, mtimeMs: 200 })],
        localIndexEntries: [entry('a.txt', { remoteVersion: 'local-index-a' }), entry('b.txt', { remoteVersion: 'local-index-b' })],
        baseEntries: [
          entry('a.txt', { localBase: { size: 10, mtimeMs: 100 }, remoteBase: { size: 10, mtimeMs: 100 } }),
          entry('b.txt', { localBase: { size: 10, mtimeMs: 100 }, remoteBase: { size: 10, mtimeMs: 100 } }),
        ],
        probes: [probe('a.txt'), probe('b.txt')],
      });
    },
    async uploadLocal(path, _kind, expectedIndexVersion) {
      uploads.push(path);
      expectedVersions.push(expectedIndexVersion);
      if (path === 'a.txt') await firstGate;
      return { ok: true };
    },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).currentPath === 'a.txt'));
  currentRemote = [
    entry('a.txt'),
    entry('b.txt', { size: 30, mtimeMs: 300, fileId: 'remote-b-new' }),
  ];
  releaseFirst();
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'partial'));
  const job = service.getStatus(started.jobId);
  assert.deepEqual(uploads, ['a.txt'], 'a stale second upload must not reach lifecycle');
  assert.equal(expectedVersions[0], preview.plan.items.find((planned) => planned.path === 'a.txt').snapshot.localIndexVersion);
  assert.equal(getItem(job, 'a.txt').state, 'done');
  assert.equal(getItem(job, 'b.txt').state, 'conflict');
  assert.match(getItem(job, 'b.txt').reason, /snapshot-changed/);
});

test('start revalidates the plan revision/fingerprints and performs no stale operation', async () => {
  let snapshotCalls = 0;
  let uploads = 0;
  const service = new SyncJobService({
    async getSnapshot() {
      snapshotCalls++;
      return snapshot({ localEntries: [entry('stale.txt', { mtimeMs: snapshotCalls === 1 ? 100 : 200 })], probes: [probe('stale.txt')] });
    },
    async uploadLocal() { uploads++; return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'failed');
  assert.equal(uploads, 0);
  assert.equal(service.getStatus(started.jobId).state, 'failed');
});

test('job cancellation stops future items, drains current item, and exposes cancelling state', async () => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const uploads = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshot({ localEntries: [entry('one.txt'), entry('two.txt')], probes: [probe('one.txt'), probe('two.txt')] });
    },
    async uploadLocal(path) {
      uploads.push(path);
      if (path === 'one.txt') await gate;
      return { ok: true };
    },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).currentPath === 'one.txt'));
  const busy = await service.start(preview.planId, preview.planRevision);
  assert.equal(busy.status, 'busy');
  assert.equal(service.cancel(started.jobId).state, 'cancelling');
  releaseFirst();
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'cancelled'));
  const job = service.getStatus(started.jobId);
  assert.deepEqual(uploads, ['one.txt']);
  assert.equal(getItem(job, 'one.txt').state, 'done');
  assert.equal(getItem(job, 'two.txt').state, 'cancelled');
});

test('local-to-cloud job uploads files concurrently up to configured transfer limit', async () => {
  const localSnapshot = snapshot({
    localEntries: [entry('parallel-a.txt'), entry('parallel-b.txt'), entry('parallel-c.txt')],
    probes: [probe('parallel-a.txt'), probe('parallel-b.txt'), probe('parallel-c.txt')],
  });
  let active = 0;
  let maximumActive = 0;
  let releaseUploads;
  const uploadGate = new Promise((resolve) => { releaseUploads = resolve; });
  const startedUploads = [];
  const service = new SyncJobService({
    async getSnapshot() { return localSnapshot; },
    async uploadLocal(path) {
      active++;
      maximumActive = Math.max(maximumActive, active);
      startedUploads.push(path);
      await uploadGate;
      active--;
      return { ok: true };
    },
    async getPlaceholder(path) { return localSnapshot.probes.find((item) => item.path === path) || null; },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
    getMaxConcurrent: () => 2,
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => startedUploads.length === 2), 'two files should enter upload before either completes');
  assert.equal(maximumActive, 2);
  assert.equal(service.getStatus(started.jobId).items.filter((item) => item.state === 'running').length, 2);
  releaseUploads();
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  assert.equal(maximumActive, 2);
  assert.deepEqual(startedUploads.sort(), ['parallel-a.txt', 'parallel-b.txt', 'parallel-c.txt']);
  assert.ok(service.getStatus(started.jobId).items.every((item) => item.state === 'done'));
});
