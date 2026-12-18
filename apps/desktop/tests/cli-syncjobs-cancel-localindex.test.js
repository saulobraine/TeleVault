'use strict';
// Late-cancel x localindex-unchanged interaction: with the planner guards in
// place, items already in the local index classify unchanged and enter the job
// with state unchanged (never queued, never re-uploaded). Question: when a
// late cancel lands on the last eligible item, does the tail close completed
// (all items successful) without resending the unchanged ones, and does the
// publication still cover every finished item?
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SyncJobService } = require('../src/cfapi/sync-jobs');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');
const { planPublication } = require('../src/cfapi/sync-publish');

const ELIGIBLE = ['a.txt', 'c.txt'];
const UNCHANGED = ['b.txt', 'd.txt'];
const ALL_ITEMS = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
const TERMINAL_JOB_STATES = new Set(['completed', 'partial', 'failed', 'cancelled']);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fileEntry(p) {
  return { path: p, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true };
}

function journalEntryFor(p) {
  return {
    path: p,
    type: 'file',
    remoteFileId: 'rem-' + p,
    size: 10,
    remoteMtimeMs: 100,
    localFileId: 'loc-' + p,
    lastUsn: 0,
    localMtimeMs: 100,
    pinState: 'unspecified',
    hydrated: true,
    inSync: true,
    lastError: null,
    conflictOrigin: null,
  };
}

function makeHarness(workdir, hooks = {}, localIndexPaths = UNCHANGED) {
  const journal = new SyncJournalStore(path.join(workdir, 'journal.json'));
  for (const relPath of localIndexPaths) {
    journal.upsert(journalEntryFor(relPath));
  }
  journal.saveSync();
  const gates = new Map();
  const calls = [];
  const touched = [];
  const service = new SyncJobService({
    async getSnapshot() {
      return {
        syncRootPath: 'C:\\SyncRoot',
        indexRevision: 4,
        remoteEntries: [],
        localEntries: ALL_ITEMS.map(fileEntry),
        localIndexEntries: localIndexPaths.map(fileEntry),
        baseEntries: [],
        probes: ALL_ITEMS.map((p) => ({ path: p, exists: true, isPlaceholder: false, hydrated: true })),
      };
    },
    async uploadLocal(relPath) {
      calls.push(relPath);
      const gate = deferred();
      gates.set(relPath, gate);
      await gate.promise;
      journal.upsert(journalEntryFor(relPath));
      journal.saveSync();
      touched.push({
        path: '/' + relPath,
        expectedVersion: null,
        uploadedNode: { path: '/' + relPath, type: 'file', size: 10, mtimeMs: 100, msgId: 9000 },
      });
      return { ok: true };
    },
    async getPlaceholder(p) { return { path: p, exists: true, isPlaceholder: false, hydrated: true }; },
    async materializePlaceholder() { },
    async hydratePlaceholder() { },
    onUpdate: hooks.onUpdate || (() => { }),
  });
  return { service, journal, gates, calls, touched };
}

async function withMixedWorkdir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tv-cancel-localindex-'));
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

async function startJob(service) {
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  return { jobId: started.jobId, eligibleItems: preview.eligibleItems };
}

async function waitTerminal(service, jobId, timeoutMs = 3000) {
  const found = await waitFor(() => {
    const snap = service.getStatus(jobId);
    return snap && TERMINAL_JOB_STATES.has(snap.state);
  }, timeoutMs);
  assert.ok(found, 'job nunca terminou: ' + jobId);
  return service.getStatus(jobId);
}

async function releaseWhenStarted(harness, relPath) {
  const seen = await waitFor(() => harness.calls.includes(relPath));
  assert.ok(seen, 'uploadLocal nunca iniciou ' + relPath);
  harness.gates.get(relPath).resolve();
}

function loadJournalPaths(workdir) {
  const store = new SyncJournalStore(path.join(workdir, 'journal.json'));
  return store.list().map((entryInfo) => entryInfo.path).sort();
}

async function assertServiceFree(service, label) {
  const dry = await service.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(dry.status, 'ready', label + ': servico ocupado apos terminal');
}
async function variantCancelDuringLastEligible() {
  return withMixedWorkdir(async (workdir) => {
    const harness = makeHarness(workdir);
    const { jobId, eligibleItems } = await startJob(harness.service);
    assert.equal(eligibleItems, 2);
    await releaseWhenStarted(harness, 'a.txt');
    const cStarted = await waitFor(() => harness.calls.includes('c.txt'));
    assert.ok(cStarted, 'uploadLocal nunca iniciou c.txt');
    harness.service.cancel(jobId);
    harness.gates.get('c.txt').resolve();
    const snap = await waitTerminal(harness.service, jobId);
    await assertServiceFree(harness.service, 'T1');
    return { snap, calls: harness.calls.slice(), journalPaths: loadJournalPaths(workdir), touched: harness.touched.slice(), workdir };
  });
}

test('T1 cancel tardio no ultimo elegivel sobre misto done+unchanged: cancelled (precedencia) sem reenviar unchanged', { timeout: 30000 }, async () => {
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const outcome = await variantCancelDuringLastEligible();
    // Contrato (opcao b): cancel durante o ultimo elegivel — o item em voo
    // conclui 'done' cooperativo, mas o job fecha 'cancelled', nunca
    // 'completed' sob cancelRequested (sync-jobs.ts _run).
    assert.equal(outcome.snap.state, 'cancelled', 'T1 iter ' + iteration + ': ' + outcome.snap.state);
    assert.deepEqual(outcome.calls.slice().sort(), ELIGIBLE.slice().sort());
    const byPath = new Map(outcome.snap.items.map((item) => [item.path, item.state]));
    assert.equal(byPath.get('a.txt'), 'done');
    assert.equal(byPath.get('c.txt'), 'done');
    assert.equal(byPath.get('b.txt'), 'unchanged');
    assert.equal(byPath.get('d.txt'), 'unchanged');
    assert.deepEqual(outcome.journalPaths, ALL_ITEMS.slice().sort());
  }
});

test('T2 cancel apos primeiro elegivel: misto fecha cancelled sem reenviar unchanged', { timeout: 30000 }, async () => {
  for (let iteration = 0; iteration < 10; iteration += 1) {
    await withMixedWorkdir(async (workdir) => {
      let jobId = null;
      let cancelSent = false;
      const harness = makeHarness(workdir, {
        onUpdate: (snap) => {
          if (cancelSent || !snap || !jobId) return;
          const first = snap.items.find((item) => item.path === 'a.txt');
          if (first && first.state === 'done') {
            cancelSent = true;
            harness.service.cancel(jobId);
          }
        },
      });
      const startedInfo = await startJob(harness.service);
      jobId = startedInfo.jobId;
      await releaseWhenStarted(harness, 'a.txt');
      // Contrato (decisao Watchtower, opcao b): sob cancelRequested o job
      // fecha SEMPRE 'cancelled' — cancel() expoe 'cancelling' prometendo
      // paralisacao, e fechar 'completed' mentiria sobre a intencao. Itens
      // seguem cooperativos: o em voo conclui 'done', os queued viram
      // 'cancelled'. Os dois timings abaixo diferem so no item c.txt
      // (done se ja iniciou / cancelled se nem iniciou); o estado do job e
      // 'cancelled' nos dois. Liberar o gate de c.txt e parte do harness:
      // sem isso o ramo em-voo prendia o job em 'cancelling' ate 3s.
      const cStartedT2 = await waitFor(() => harness.calls.includes('c.txt'), 500);
      if (cStartedT2 && harness.gates.has('c.txt')) harness.gates.get('c.txt').resolve();
      const snap = await waitTerminal(harness.service, jobId);
      assert.ok(cancelSent, 'T2: cancel via onUpdate nunca disparou');
      const cInFlight = cStartedT2 && harness.calls.includes('c.txt');
      assert.equal(snap.state, 'cancelled', 'T2 iter ' + iteration + ': ' + snap.state);
      // assertNotCancelledAllDone como consequencia do contrato: cancelled
      // com todos done = uploads concluidos + intencao do usuario registrada
      // — nao e incoerencia; completed sob cancel e que mentia.
      assert.deepEqual(harness.calls.slice().sort(), cInFlight ? ['a.txt', 'c.txt'] : ['a.txt']);
      const byPath = new Map(snap.items.map((item) => [item.path, item.state]));
      assert.equal(byPath.get('a.txt'), 'done');
      assert.equal(byPath.get('c.txt'), cInFlight ? 'done' : 'cancelled');
      assert.equal(byPath.get('b.txt'), 'unchanged');
      assert.equal(byPath.get('d.txt'), 'unchanged');
      assert.deepEqual(loadJournalPaths(workdir), cInFlight ? ALL_ITEMS.slice().sort() : ['a.txt', 'b.txt', 'd.txt']);
      await assertServiceFree(harness.service, 'T2');
    });
  }
});

test('T3 conjunto todo unchanged pelo indice local: zero elegiveis, completed sem uploads', { timeout: 30000 }, async () => {
  for (let iteration = 0; iteration < 5; iteration += 1) {
    await withMixedWorkdir(async (workdir) => {
      const harness = makeHarness(workdir, {}, ALL_ITEMS);
      const preview = await harness.service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
      assert.equal(preview.status, 'ready');
      assert.equal(preview.eligibleItems, 0, 'T3 iter ' + iteration);
      const started = await harness.service.start(preview.planId, preview.planRevision);
      assert.equal(started.status, 'started');
      const snap = await waitTerminal(harness.service, started.jobId);
      assert.equal(snap.state, 'completed');
      assert.deepEqual(harness.calls, []);
      assert.ok(snap.items.every((item) => item.state === 'unchanged'));
    });
  }
});

test('T4 publicacao apos job misto completo precisa conter tambem os unchanged do indice local', { timeout: 30000 }, async () => {
  for (let iteration = 0; iteration < 5; iteration += 1) {
    await withMixedWorkdir(async (workdir) => {
      const harness = makeHarness(workdir);
      const { jobId } = await startJob(harness.service);
      await releaseWhenStarted(harness, 'a.txt');
      await releaseWhenStarted(harness, 'c.txt');
      const snap = await waitTerminal(harness.service, jobId);
      assert.equal(snap.state, 'completed');
      const remote = { app: 'televault', version: 1, rev: 0, nodes: [] };
      const adopted = snap.items
        .filter((item) => item.state === 'unchanged' && item.reason === 'local-index-matches-disk-remote-unpublished')
        .map((item) => ({
          path: '/' + item.path,
          expectedVersion: null,
          uploadedNode: { path: '/' + item.path, type: 'file', size: 10, mtimeMs: 100, msgId: 9000 },
        }));
      const publication = planPublication(remote, harness.touched, adopted);
      assert.equal(publication.status, 'ready');
      const publishedPaths = publication.json.nodes.map((node) => node.path).sort();
      assert.deepEqual(
        publishedPaths,
        ['/a.txt', '/b.txt', '/c.txt', '/d.txt'],
        'T4 iter ' + iteration + ': publicado diverge dos itens terminais concluidos',
      );
    });
  }
});
test('T5 adotado com remoto criado por outro escritor aborta como conflito (CAS preservado)', () => {
  const remote = { app: 'televault', version: 1, rev: 3, nodes: [{ path: '/b.txt', type: 'file', size: 55, mtimeMs: 55, msgId: 4242 }] };
  const adopted = [{ path: '/b.txt', expectedVersion: null, uploadedNode: { path: '/b.txt', type: 'file', size: 10, mtimeMs: 100, msgId: 9000 } }];
  const publication = planPublication(remote, [], adopted);
  assert.equal(publication.status, 'conflict');
  assert.equal(publication.path, '/b.txt');
});
