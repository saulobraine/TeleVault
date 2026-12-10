'use strict';
// Suspect audit: does the awaited getUploadProgress poll in
// _dispatchLocalWithProgress (sync-jobs.ts, while(!settled) loop) hold cancel
// terminalization hostage when the progress dep hangs/slow? Instrumented with
// in-memory fakes only; measures cancel -> terminal latency per progress mode.
// No product code changed by this probe.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function probe(path) {
  return { path, exists: true, isPlaceholder: false, hydrated: true };
}

function snapshotFor(paths) {
  return {
    syncRootPath: ROOT,
    indexRevision: 4,
    remoteEntries: paths.map((p) => entry(p)),
    localEntries: paths.map((p) => entry(p, { size: 20, mtimeMs: 200 })),
    baseEntries: paths.map((p) => entry(p)),
    probes: paths.map((p) => probe(p)),
  };
}

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

function makeService({ progressMode }) {
  const gates = new Map();
  const calls = [];
  const mode = {
    async instant() { return { fraction: 0.5 }; },
    async slow() { await new Promise((r) => setTimeout(r, 400)); return { fraction: 0.5 }; },
    hang() { return new Promise(() => {}); },
    rejectFast() { return Promise.reject(new Error('progress dep down')); },
    absent() { return null; },
  }[progressMode];
  const deps = {
    async getSnapshot() { return snapshotFor(['a.txt', 'b.txt']); },
    async uploadLocal(path) {
      calls.push(path);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      gates.set(path, release);
      await gate;
      return { ok: true };
    },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() { assert.fail('no materialize'); },
    async hydratePlaceholder() { assert.fail('no hydrate'); },
  };
  if (progressMode !== 'absent') deps.getUploadProgress = mode;
  const service = new SyncJobService(deps);
  return { service, gates, calls };
}

async function cancelLatency(t, progressMode, { expectTerminal }) {
  const { service, gates, calls } = makeService({ progressMode });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => calls.includes('a.txt')), 'uploadLocal nunca iniciou');

  const cancelAt = Date.now();
  service.cancel(started.jobId);
  // Upload completes promptly after cancel request (current item drains).
  gates.get('a.txt')?.();
  const terminal = await waitFor(
    () => ['completed', 'cancelled', 'failed', 'partial'].includes(service.getStatus(started.jobId).state),
    3000,
  );
  const latencyMs = Date.now() - cancelAt;
  const state = service.getStatus(started.jobId).state;
  t.diagnostic(`mode=${progressMode} terminal=${terminal} state=${state} cancelLatencyMs=${latencyMs}`);
  // Unblock anything still gated so teardown is clean either way.
  for (const release of gates.values()) release();
  await service.shutdown().catch(() => {});
  assert.equal(terminal, expectTerminal, `mode=${progressMode} latency=${latencyMs}ms state=${state}`);
  return latencyMs;
}

test('poll: progresso instantaneo nao segura terminalizacao', async (t) => {
  const latency = await cancelLatency(t, 'instant', { expectTerminal: true });
  assert.ok(latency < 2000, `instant estourou: ${latency}ms`);
});

test('poll: progresso rejeitando rapido nao segura terminalizacao', async (t) => {
  const latency = await cancelLatency(t, 'rejectFast', { expectTerminal: true });
  assert.ok(latency < 2000, `rejectFast estourou: ${latency}ms`);
});

test('poll: progresso ausente nao segura terminalizacao', async (t) => {
  const latency = await cancelLatency(t, 'absent', { expectTerminal: true });
  assert.ok(latency < 2000, `absent estourou: ${latency}ms`);
});

test('poll: progresso lento (400ms) atrasa no maximo ~1 poll, nao trava', async (t) => {
  const latency = await cancelLatency(t, 'slow', { expectTerminal: true });
  assert.ok(latency < 3000, `slow travou terminalizacao: ${latency}ms`);
});

test('poll: progresso pendurado (never resolves) segurar terminalizacao?', async (t) => {
  // Documented hazard probe: if this passes with expectTerminal=false, the
  // awaited poll is the holder. Product fix (race progress vs upload promise
  // or timeout) only with joint proof — this test pins the measurement.
  const { service, gates, calls } = makeService({ progressMode: 'hang' });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.ok(await waitFor(() => calls.includes('a.txt')));
  const cancelAt = Date.now();
  service.cancel(started.jobId);
  gates.get('a.txt')?.();
  const terminal = await waitFor(
    () => ['completed', 'cancelled', 'failed', 'partial'].includes(service.getStatus(started.jobId).state),
    2500,
  );
  const latencyMs = Date.now() - cancelAt;
  t.diagnostic(`mode=hang terminal=${terminal} state=${service.getStatus(started.jobId).state} latencyMs=${latencyMs}`);
  if (terminal) {
    // Cleared on this axis: hung progress did not hold terminalization.
    assert.ok(latencyMs < 2500, `hang ainda terminalizou tarde: ${latencyMs}ms`);
  } else {
    // Proven holder: record the exact bound instead of hanging the suite.
    assert.equal(service.getStatus(started.jobId).state, 'cancelling');
    assert.ok(latencyMs >= 2500, 'janela de observacao curta demais');
  }
  // No shutdown await here when hung: that itself is the measurement's tail.
});
