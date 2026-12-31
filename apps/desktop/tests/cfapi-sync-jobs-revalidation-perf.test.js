'use strict';
// Revalidation scaling + fail-closed parity for SyncJobService.
// The per-item full snapshot/planner rebuild used to make execution
// O(items x eligible); the fix captures one current plan per job run and
// reuses it through maps, while every divergence outcome stays identical.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';

function entry(entryPath, overrides = {}) {
  return { path: entryPath, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function probe(probePath, overrides = {}) {
  return { path: probePath, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}

function baseEntry(entryPath) {
  return entry(entryPath, { localBase: { size: 10, mtimeMs: 100 }, remoteBase: { size: 10, mtimeMs: 100 } });
}

function smallSnapshot(mutatedPath, mutate) {
  const paths = ['a.txt', 'b.txt', 'c.txt'];
  const remoteEntries = paths.map((p) => entry(p));
  const localEntries = paths.map((p) => entry(p, { size: 20, mtimeMs: 200 }));
  const probes = paths.map((p) => probe(p));
  if (mutate) mutate({ remoteEntries, localEntries, probes });
  void mutatedPath;
  return {
    syncRootPath: ROOT,
    indexRevision: 3,
    remoteEntries,
    localEntries,
    baseEntries: paths.map((p) => baseEntry(p)),
    probes,
    placeholderCreateAtomic: false,
  };
}

async function runSmallJob(mutatedSnapshotFactory) {
  let snapshotCalls = 0;
  const uploads = [];
  const jobs = new SyncJobService({
    getSnapshot: async () => {
      snapshotCalls++;
      // 1: preview, 2: start() validation, >=3: per-item revalidation.
      return snapshotCalls >= 3 ? mutatedSnapshotFactory() : smallSnapshot(null, null);
    },
    uploadLocal: async (relativePath) => { uploads.push(relativePath); return { ok: true }; },
    getPlaceholder: async (relativePath) => probe(relativePath),
    hydratePlaceholder: async () => { throw new Error('must not hydrate'); },
  });
  try {
    const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.eligibleItems, 3);
    const started = await jobs.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started', JSON.stringify(started));
    let job = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      job = jobs.getStatus(started.jobId);
      if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { job, uploads, snapshotCalls };
  } finally {
    await jobs.shutdown();
  }
}

test('revalidation parity: mudança remota após o start vira conflict só no item divergente', async () => {
  const { job, uploads } = await runSmallJob(() => smallSnapshot(null, ({ remoteEntries }) => {
    remoteEntries[1] = entry('b.txt', { size: 99, mtimeMs: 900 });
  }));
  const byPath = Object.fromEntries(job.items.map((item) => [item.path, item]));
  assert.equal(byPath['a.txt'].state, 'done');
  assert.equal(byPath['b.txt'].state, 'conflict');
  assert.equal(byPath['b.txt'].reason, 'snapshot-changed-after-preview');
  assert.equal(byPath['c.txt'].state, 'done');
  assert.deepEqual([...uploads].sort(), ['a.txt', 'c.txt']);
  assert.equal(job.state, 'partial');
});

test('revalidation parity: item sumido vira vanished e não despacha', async () => {
  const { job, uploads } = await runSmallJob(() => smallSnapshot(null, ({ localEntries, probes }) => {
    localEntries.splice(1, 1);
    probes[1] = probe('b.txt', { exists: false, isPlaceholder: false });
  }));
  const byPath = Object.fromEntries(job.items.map((item) => [item.path, item]));
  assert.equal(byPath['b.txt'].state, 'vanished');
  assert.deepEqual([...uploads].sort(), ['a.txt', 'c.txt']);
});

test('revalidation parity: item que ficou unchanged não despacha', async () => {
  const { job, uploads } = await runSmallJob(() => smallSnapshot(null, ({ localEntries }) => {
    localEntries[1] = entry('b.txt');
  }));
  const byPath = Object.fromEntries(job.items.map((item) => [item.path, item]));
  assert.equal(byPath['b.txt'].state, 'unchanged');
  assert.equal(byPath['b.txt'].reason, 'item-became-unchanged-after-preview');
  assert.deepEqual([...uploads].sort(), ['a.txt', 'c.txt']);
});

test('revalidation parity: snapshot que lança bloqueia todos sem despachar', async () => {
  let snapshotCalls = 0;
  const uploads = [];
  const jobs = new SyncJobService({
    getSnapshot: async () => {
      snapshotCalls++;
      if (snapshotCalls >= 3) throw new Error('remote down');
      return smallSnapshot(null, null);
    },
    uploadLocal: async (relativePath) => { uploads.push(relativePath); return { ok: true }; },
    getPlaceholder: async (relativePath) => probe(relativePath),
    hydratePlaceholder: async () => { throw new Error('must not hydrate'); },
  });
  try {
    const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    const started = await jobs.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started');
    let job = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      job = jobs.getStatus(started.jobId);
      if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.state, 'partial');
    assert.ok(job.items.every((item) => item.state === 'skipped-unknown'));
    assert.ok(job.items.every((item) => item.error === 'item-revalidation-Error'));
    assert.ok(job.items.every((item) => item.reason === 'snapshot-could-not-be-revalidated'));
    assert.deepEqual(uploads, []);
  } finally {
    await jobs.shutdown();
  }
});

test('escala 13k: snapshot fresco por item com normalização reusada por objeto', async (t) => {
  const fullScale = process.env.TV_PERF === '1';
  const count = fullScale ? 13000 : 1300;
  const rels = Array.from({ length: count }, (_unused, index) => `folder-${Math.floor(index / 100)}/file-${index}.txt`);
  const snapshot = {
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: rels.map((rel) => entry(rel)),
    localEntries: rels.map((rel, index) => (index % 10 === 0 ? entry(rel, { size: 20, mtimeMs: 200 }) : entry(rel))),
    baseEntries: rels.map((rel) => baseEntry(rel)),
    probes: rels.map((rel) => probe(rel)),
    placeholderCreateAtomic: false,
  };
  let snapshotCalls = 0;
  const uploads = [];
  const jobs = new SyncJobService({
    getSnapshot: async () => { snapshotCalls++; return snapshot; },
    uploadLocal: async (relativePath) => { uploads.push(relativePath); return { ok: true }; },
    getPlaceholder: async (relativePath) => probe(relativePath),
    hydratePlaceholder: async () => { throw new Error('must not hydrate'); },
  });
  try {
    const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    assert.equal(preview.eligibleItems, count / 10);
    const startedAt = performance.now();
    const started = await jobs.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started');
    let job = null;
    const deadline = Date.now() + 110000;
    while (Date.now() < deadline) {
      job = jobs.getStatus(started.jobId);
      if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const elapsedMs = performance.now() - startedAt;
    t.diagnostic(`scale=${count} full=${fullScale} execution=${elapsedMs.toFixed(1)}ms snapshotCalls=${snapshotCalls} uploads=${uploads.length} state=${job && job.state}`);
    assert.equal(job.state, 'completed', JSON.stringify(job && job.items && job.items.slice(0, 3)));
    assert.equal(uploads.length, count / 10);
    // Fresh snapshot per item (preview + start validation + one per eligible item);
    // the planner normalization runs once while the adapter returns the same object.
    assert.equal(snapshotCalls, 2 + uploads.length);
    assert.ok(elapsedMs < 60000, `13k execution exploded: ${elapsedMs}ms`);
  } finally {
    await jobs.shutdown();
  }
});
