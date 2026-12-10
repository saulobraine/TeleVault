'use strict';
// Contract + perf hunt for SyncJobService.onUpdate coalescing.
// Batching premise: many _touch calls happen back-to-back per item (running,
// terminal, finally, progress). Coalescing intermediate snapshots within one
// synchronous turn preserves the final observable snapshot and throttle-era
// progress, but NOT synchronous reentrancy. This suite pins both sides:
//  - terminal snapshots are delivered synchronously (incl. reentrant cancel),
//  - intermediate same-turn touches coalesce to the latest state,
//  - delivery order stays monotonic per job (no stale snapshot after fresh),
//  - 8000-item local-to-cloud run with a real listener stays bounded.
// In-memory fakes only; no disk, network, Telegram or profile access.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function probe(path, overrides = {}) {
  return { path, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}

function snapshotFor(paths) {
  return {
    syncRootPath: ROOT,
    indexRevision: 4,
    remoteEntries: paths.map((path) => entry(path)),
    localEntries: paths.map((path) => entry(path, { size: 20, mtimeMs: 200 })),
    baseEntries: paths.map((path) => entry(path)),
    probes: paths.map((path) => probe(path)),
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

function itemOf(snap, path) {
  return snap.items.find((item) => item.path === path);
}

async function tick(times = 3) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('contrato: touch intermediário em retrying é observável após dreno de microtasks', async () => {
  const states = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshotFor(['retry.txt']);
    },
    async uploadLocal() { return { ok: false, error: 'upload-retry-pending' }; },
    hasPendingLocalUpload: () => true,
    async retryLocalUpload() { return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() { assert.fail('local upload must not hydrate'); },
    onUpdate: (job) => states.push(itemOf(job, 'retry.txt')?.state),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  await tick();
  assert.equal(itemOf(service.getStatus(started.jobId), 'retry.txt').state, 'done');
  assert.ok(states.includes('retrying'), `retrying nunca observado: ${JSON.stringify(states)}`);
});

test('contrato: cancel reentrante via onUpdate no último done continua disparando', async () => {
  let jobId = null;
  let cancelSent = false;
  let releaseB;
  let releaseC;
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const gateC = new Promise((resolve) => { releaseC = resolve; });
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshotFor(['a.txt', 'b.txt', 'c.txt']);
    },
    async uploadLocal(path) {
      if (path === 'b.txt') await gateB;
      if (path === 'c.txt') await gateC;
      return { ok: true };
    },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() { assert.fail('local upload must not hydrate'); },
    onUpdate: (snap) => {
      if (cancelSent || !jobId || !snap) return;
      const last = itemOf(snap, 'c.txt');
      if (last && last.state === 'done') {
        cancelSent = true;
        service.cancel(jobId);
      }
    },
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  jobId = started.jobId;
  assert.ok(await waitFor(() => itemOf(service.getStatus(jobId), 'b.txt').state === 'running'));
  releaseB();
  assert.ok(await waitFor(() => itemOf(service.getStatus(jobId), 'c.txt').state === 'running'));
  releaseC();
  assert.ok(await waitFor(() => ['completed', 'partial', 'cancelled', 'failed'].includes(service.getStatus(jobId).state)));
  await tick();
  assert.ok(cancelSent, 'cancel reentrante via onUpdate nunca disparou');
  await service.shutdown();
});

test('contrato: ordens entregues são monotônicas por job (sem snapshot velho depois de novo)', async () => {
  const delivered = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return snapshotFor(['a.txt', 'b.txt', 'c.txt']);
    },
    async uploadLocal() { return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() { assert.fail('local upload must not hydrate'); },
    onUpdate: (snap) => delivered.push({
      state: snap.state,
      a: itemOf(snap, 'a.txt')?.state,
      b: itemOf(snap, 'b.txt')?.state,
      c: itemOf(snap, 'c.txt')?.state,
      finished: snap.finishedItems,
    }),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'completed'));
  await tick();
  assert.ok(delivered.length >= 2, `esperava ao menos queued+terminal: ${JSON.stringify(delivered)}`);
  let previousFinished = -1;
  for (const snap of delivered) {
    assert.ok(snap.finished >= previousFinished, `ordem regrediu: ${JSON.stringify(delivered)}`);
    previousFinished = snap.finished;
  }
  const terminal = delivered[delivered.length - 1];
  assert.equal(terminal.state, 'completed');
  assert.equal(terminal.finished, 3);
  await service.shutdown();
});

function syntheticLargeSnapshot(itemCount) {
  const paths = [];
  for (let index = 0; index < itemCount; index += 1) {
    paths.push(`folder-${Math.floor(index / 100)}/file-${index}.txt`);
  }
  return snapshotFor(paths);
}

test('perf: 8000 itens com listener termina limitado e entrega terminal', async (t) => {
  const itemCount = 8000;
  const snapshot = syntheticLargeSnapshot(itemCount);
  let calls = 0;
  let lastState = null;
  let lastFinished = -1;
  const service = new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal() { return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() { assert.fail('upload direction must not materialize'); },
    async hydratePlaceholder() { assert.fail('upload direction must not hydrate'); },
    onUpdate: (snap) => {
      calls += 1;
      lastState = snap.state;
      lastFinished = snap.finishedItems;
    },
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const heapBefore = process.memoryUsage().heapUsed;
  const startedAt = performance.now();
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  const done = await waitFor(() => service.getStatus(started.jobId).state === 'completed', 120000);
  const elapsedMs = performance.now() - startedAt;
  await tick();
  const heapAfter = process.memoryUsage().heapUsed;
  t.diagnostic(
    `scale=${itemCount} elapsed=${elapsedMs.toFixed(1)}ms onUpdateCalls=${calls} `
    + `lastState=${lastState} lastFinished=${lastFinished} heapDeltaMiB=${((heapAfter - heapBefore) / 1048576).toFixed(1)}`,
  );
  assert.equal(done, true);
  assert.equal(lastState, 'completed');
  assert.equal(lastFinished, itemCount);
  // Decisao (a) do Watchtower sobre a arvore integrada (fix do Marlowe):
  // flush SINCRONO em item terminal (itemJustFinished no _touch) restaura
  // ate 2 entregas/item — running+terminal por item. O contrato que NAO
  // afrouxa e o do cancel: transicao de item terminal entregue antes de
  // _run avancar (testes de contrato acima) + monotonia + terminal final.
  // Tempo absoluto e diagnostico (maquina compartilhada); janela por
  // frame/immediate segue rejeitada por perder estados curtos (retrying).
  assert.ok(calls <= 2 * itemCount + 1, `callbacks por item explodiram: calls=${calls} elapsed=${elapsedMs}ms`);
  assert.ok(elapsedMs < 30000, `8000 com listener travou: ${elapsedMs}ms calls=${calls}`);
  await service.shutdown();
});
