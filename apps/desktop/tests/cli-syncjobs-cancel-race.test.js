'use strict';
// Cancel x completion race hunt on the real SyncJobService with gated fakes.
// Invariants per iteration: single stable terminal state, no stuck item,
// journal unique and equal to done items, service not busy afterwards.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SyncJobService } = require('../src/cfapi/sync-jobs');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

const ITEMS = ['a.txt', 'b.txt', 'c.txt'];
const TERMINAL_ITEM_STATES = new Set([
  'done', 'placeholder-created', 'unchanged', 'conflict', 'skipped-unknown',
  'vanished', 'hydrate-explicit-only', 'failed', 'cancelled',
]);
const TERMINAL_JOB_STATES = new Set(['completed', 'partial', 'failed', 'cancelled']);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function entry(p) {
  return { path: p, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true };
}

function probe(p) {
  return { path: p, exists: true, isPlaceholder: false, hydrated: true };
}

function makeHarness(workdir, hooks = {}) {
  const journal = new SyncJournalStore(path.join(workdir, 'journal.json'));
  const gates = new Map();
  const started = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return {
        syncRootPath: 'C:\\SyncRoot',
        indexRevision: 4,
        remoteEntries: [],
        baseEntries: [],
        localEntries: ITEMS.map(entry),
        probes: ITEMS.map(probe),
      };
    },
    async uploadLocal(relPath) {
      started.push(relPath);
      const gate = deferred();
      gates.set(relPath, gate);
      await gate.promise;
      journal.upsert({
        path: relPath,
        type: 'file',
        remoteFileId: 'rem-' + relPath,
        size: 10,
        remoteMtimeMs: 100,
        localFileId: 'loc-' + relPath,
        lastUsn: 0,
        localMtimeMs: 100,
        pinState: 'unspecified',
        hydrated: true,
        inSync: true,
        lastError: null,
        conflictOrigin: null,
      });
      journal.saveSync();
      return { ok: true };
    },
    async getPlaceholder(p) { return probe(p); },
    async materializePlaceholder() { },
    async hydratePlaceholder() { },
    onUpdate: hooks.onUpdate || (() => { }),
  });
  return { service, journal, gates, started };
}

async function withJobWorkdir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tv-cancel-race-'));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(2);
  }
  return predicate();
}

async function startJob(harness) {
  const preview = await harness.service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const started = await harness.service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  return started.jobId;
}

async function releaseWhenStarted(harness, relPath) {
  const seen = await waitFor(() => harness.started.includes(relPath));
  assert.ok(seen, 'uploadLocal nunca iniciou ' + relPath);
  harness.gates.get(relPath).resolve();
}

async function waitTerminal(service, jobId, timeoutMs = 3000) {
  const found = await waitFor(() => {
    const snap = service.getStatus(jobId);
    return snap && TERMINAL_JOB_STATES.has(snap.state);
  }, timeoutMs);
  assert.ok(found, 'job nunca chegou a estado terminal (preso): ' + jobId);
  return service.getStatus(jobId);
}

async function assertCoherent(service, jobId, journal, label) {
  const snap = await waitTerminal(service, jobId);
  await delay(15);
  const again = service.getStatus(jobId);
  assert.equal(again.state, snap.state, label + ': estado oscilou ' + snap.state + ' -> ' + again.state);
  assert.deepEqual(
    again.items.map((item) => item.state),
    snap.items.map((item) => item.state),
    label + ': itens oscilaram',
  );
  for (const item of snap.items) {
    assert.ok(
      TERMINAL_ITEM_STATES.has(item.state),
      label + ': item preso ' + item.path + '=' + item.state,
    );
  }
  const donePaths = snap.items.filter((item) => item.state === 'done').map((item) => item.path).sort();
  const journalPaths = journal.list().map((entryInfo) => entryInfo.path).sort();
  assert.equal(
    new Set(journalPaths).size,
    journalPaths.length,
    label + ': journal duplicado ' + journalPaths.join(','),
  );
  assert.deepEqual(journalPaths, donePaths, label + ': journal diverge dos itens done');
  assert.equal(snap.finishedItems, snap.items.filter((item) => TERMINAL_ITEM_STATES.has(item.state)).length);
  assert.equal(snap.bytesDone, snap.items.reduce((sum, item) => sum + item.bytesDone, 0));
  const dry = await service.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(dry.status, 'ready', label + ': servico ocupado apos terminal (busy fantasma)');
  return snap;
}

// Contrato (decisao Watchtower, opcao b): sob cancel, job fecha SEMPRE
// 'cancelled'. Cancelled com todos done = ultimo item concluiu cooperativo
// apos o cancel() ter exposto 'cancelling' — intencao do usuario registrada,
// nao incoerencia. O helper antigo assertNotCancelledAllDone afirmava o
// contrario (completed sob cancel) e foi removido; V1/V2 agora pinam a
// precedencia: cancel disparado => estado final cancelled.
function assertCancelledPrecedence(snap, label, cancelSent) {
  assert.ok(cancelSent, label + ': cancel via onUpdate nunca disparou');
  assert.equal(snap.state, 'cancelled', label + ': job=' + snap.jobId);
}
async function variantCancelDuringLastItem() {
  return withJobWorkdir(async (workdir) => {
    const harness = makeHarness(workdir);
    const jobId = await startJob(harness);
    await releaseWhenStarted(harness, 'a.txt');
    await releaseWhenStarted(harness, 'b.txt');
    const cStarted = await waitFor(() => harness.started.includes('c.txt'));
    assert.ok(cStarted, 'uploadLocal nunca iniciou c.txt');
    harness.service.cancel(jobId);
    harness.gates.get('c.txt').resolve();
    return assertCoherent(harness.service, jobId, harness.journal, 'V1');
  });
}

async function variantCancelAtLastDone() {
  return withJobWorkdir(async (workdir) => {
    let jobId = null;
    let cancelSent = false;
    let cancelSeenNonTerminal = false;
    const harness = makeHarness(workdir, {
      onUpdate: (snap) => {
        if (cancelSent || !snap || !jobId) return;
        const last = snap.items.find((item) => item.path === 'c.txt');
        if (last && last.state === 'done') {
          cancelSent = true;
          // Instante do cancel vs estado do job neste snapshot: se o job ja
          // esta terminal, cancel() retorna cedo sem setar cancelRequested
          // (sync-jobs.ts cancel) e a precedencia (b) nao se aplica — o
          // usuario cancelou tarde demais, completed e a verdade. Se ainda
          // nao-terminal, o cancel precedencia e o fim e 'cancelled'.
          cancelSeenNonTerminal = !TERMINAL_JOB_STATES.has(snap.state);
          harness.service.cancel(jobId);
        }
      },
    });
    jobId = await startJob(harness);
    await releaseWhenStarted(harness, 'a.txt');
    await releaseWhenStarted(harness, 'b.txt');
    await releaseWhenStarted(harness, 'c.txt');
    const snap = await assertCoherent(harness.service, jobId, harness.journal, 'V2');
    assert.ok(cancelSent, 'V2: cancelamento reentrante via onUpdate nunca disparou');
    return { snap, cancelSent, cancelSeenNonTerminal };
  });
}

async function variantCancelBetweenItems() {
  return withJobWorkdir(async (workdir) => {
    let jobId = null;
    let cancelSent = false;
    const harness = makeHarness(workdir, {
      onUpdate: (snap) => {
        if (cancelSent || !snap || !jobId) return;
        const middle = snap.items.find((item) => item.path === 'b.txt');
        if (middle && middle.state === 'done') {
          cancelSent = true;
          harness.service.cancel(jobId);
        }
      },
    });
    jobId = await startJob(harness);
    await releaseWhenStarted(harness, 'a.txt');
    await releaseWhenStarted(harness, 'b.txt');
    // Mesmo hardening do T2 (ciclo 10:06): se c.txt ja entrou em voo quando o
    // cancel via onUpdate dispara, o cancel cooperativo deixa o item concluir
    // 'done' — liberar o gate ou o job fica preso em 'cancelling' ate 3s.
    const cStartedV3 = await waitFor(
      () => harness.started.includes('c.txt')
        || TERMINAL_JOB_STATES.has(harness.service.getStatus(jobId)?.state),
      500,
    );
    const cInFlightV3 = harness.started.includes('c.txt');
    if (cStartedV3 && cInFlightV3 && harness.gates.has('c.txt')) harness.gates.get('c.txt').resolve();
    const snap = await assertCoherent(harness.service, jobId, harness.journal, 'V3');
    assert.ok(cancelSent, 'V3: cancelamento entre itens nunca disparou');
    const byPath = new Map(snap.items.map((item) => [item.path, item.state]));
    assert.equal(byPath.get('a.txt'), 'done');
    assert.equal(byPath.get('b.txt'), 'done');
    assert.equal(byPath.get('c.txt'), cInFlightV3 ? 'done' : 'cancelled');
    assert.equal(snap.state, 'cancelled');
    return snap;
  });
}

async function variantCancelImmediately() {
  return withJobWorkdir(async (workdir) => {
    const harness = makeHarness(workdir);
    const jobId = await startJob(harness);
    harness.service.cancel(jobId);
    const drainDeadline = Date.now() + 3000;
    while (Date.now() < drainDeadline) {
      const snap = harness.service.getStatus(jobId);
      if (snap && TERMINAL_JOB_STATES.has(snap.state)) break;
      for (const gate of harness.gates.values()) gate.resolve();
      await delay(2);
    }
    const snap = await assertCoherent(harness.service, jobId, harness.journal, 'V4');
    assert.equal(snap.state, 'cancelled');
    return snap;
  });
}

test('V1 cancel durante o ultimo item: loop 25 sem estado preso, journal unico e fim coerente', { timeout: 60000 }, async () => {
  const finals = [];
  for (let iteration = 0; iteration < 25; iteration += 1) {
    finals.push(await variantCancelDuringLastItem());
  }
  for (let iteration = 0; iteration < finals.length; iteration += 1) {
    assertCancelledPrecedence(finals[iteration], 'V1 iteracao ' + iteration, true);
  }
});

test('V2 cancel no instante da conclusao do ultimo item (reentrante): loop 25 coerente', { timeout: 60000 }, async () => {
  const finals = [];
  for (let iteration = 0; iteration < 25; iteration += 1) {
    finals.push(await variantCancelAtLastDone());
  }
  for (let iteration = 0; iteration < finals.length; iteration += 1) {
    const fin = finals[iteration];
    if (fin.cancelSeenNonTerminal) {
      assertCancelledPrecedence(fin.snap, 'V2 iteracao ' + iteration, fin.cancelSent);
    } else {
      // Cancel chegou apos o terminal: cancelRequested nunca foi setado,
      // completed e o estado honesto (precedencia nao se aplica a cancel tardio).
      assert.equal(fin.snap.state, 'completed', 'V2 iteracao ' + iteration + ': job=' + fin.snap.jobId);
    }
  }
});

test('V3 cancel entre itens: loop 25 termina cancelado com done+journal coerentes', { timeout: 60000 }, async () => {
  for (let iteration = 0; iteration < 25; iteration += 1) {
    await variantCancelBetweenItems();
  }
});

test('V4 cancel imediato apos start: loop 25 termina sem preso nem duplicado', { timeout: 60000 }, async () => {
  for (let iteration = 0; iteration < 25; iteration += 1) {
    await variantCancelImmediately();
  }
});