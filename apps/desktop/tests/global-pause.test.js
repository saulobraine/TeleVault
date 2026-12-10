'use strict';
// Global sync pause: coordinator gates + SyncJobService opening gates.
// Flag on: no fetch/publish/import/job starts, and the paused state is visible
// (syncInfo.pausado + typed sync-paused). Flag off: current flow unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');

const { IndexSyncCoordinator } = require('../src/engine/index-sync-coordinator.js');
const { SyncJobService } = require('../src/cfapi/sync-jobs.js');

function makeCoordinator(cfg) {
  const calls = { findLatestIndex: 0, processPending: 0, detectChannels: 0, importChannels: 0, verifyDeleted: 0 };
  const logs = [];
  const savedConfigs = [];
  const pastas = {
    list: () => [],
    topLevelFolder: () => null,
    entryFor: () => null,
    folderMap: () => ({}),
    processPending: async () => { calls.processPending++; },
    detectChannels: async () => { calls.detectChannels++; },
    importChannels: async () => { calls.importChannels++; return 0; },
    verifyDeleted: async () => { calls.verifyDeleted++; },
    reactivate: () => { throw new Error('unused'); },
    pause: () => { throw new Error('unused'); },
    pending: new Set(),
  };
  const tg = {
    peer: { id: 1n },
    async findLatestIndex() { calls.findLatestIndex++; return { msgId: 9, same: true }; },
  };
  const index = {
    meta: { sync: { chats: {} }, pastas: {} },
    liveMeta() { return this.meta; },
    stats: () => ({ files: 0 }),
    toJSON: () => ({ rev: 0 }),
    changed() {},
    saveNow() {},
    list: () => [],
  };
  const coordinator = new IndexSyncCoordinator({
    dataDir: '.',
    index,
    pastas,
    getConfig: () => cfg,
    saveConfig: (next) => { savedConfigs.push({ ...next }); },
    getTg: () => tg,
    getServer: () => null,
    getMasterKey: () => Buffer.alloc(32, 1),
    setRemoteLockedIndex: () => {},
    isStopping: () => false,
    serial: (fn) => fn(),
    log: (...args) => { logs.push(args.map(String).join(' ')); },
    emit: () => {},
    audit: () => {},
  });
  return { coordinator, calls, logs, savedConfigs };
}

test('pausa global ligada: syncNow/runFolderCycle/buscarMudancas não publicam e o estado é visível', async () => {
  const cfg = { pastasCanais: true, syncPaused: true };
  const { coordinator, calls, logs } = makeCoordinator(cfg);

  assert.equal(await coordinator.syncNow(), 0);
  assert.equal(calls.findLatestIndex, 0, 'fetchChanges não busca remoto pausado');
  assert.equal(calls.processPending, 0);
  assert.equal(calls.detectChannels, 0);
  assert.equal(calls.importChannels, 0);
  assert.equal(calls.verifyDeleted, 0);
  assert.equal(coordinator.syncInfo().pausado, true, 'estado pausado visível no syncInfo');
  assert.ok(logs.some((line) => /pausada/i.test(line)), 'log registra o motivo');

  await coordinator.runFolderCycle(true);
  assert.equal(calls.processPending, 0, 'runFolderCycle direto também é gateado');

  assert.equal(await coordinator.fetchChanges(), false);
  assert.equal(calls.findLatestIndex, 0, 'buscarMudancas direto também é gateado');
});

test('pausa global desligada/ausente: fluxo atual intacto e retomada simétrica', async () => {
  const cfg = { pastasCanais: true };
  const { coordinator, calls } = makeCoordinator(cfg);
  assert.equal(coordinator.syncInfo().pausado, false);
  assert.equal(await coordinator.syncNow(), 0);
  assert.equal(calls.findLatestIndex, 1);
  assert.equal(calls.processPending, 1);
  assert.equal(calls.importChannels, 1);
  assert.equal(calls.verifyDeleted, 1, 'ciclo completo de syncNow verifica apagados');

  cfg.syncPaused = true;
  assert.equal(await coordinator.syncNow(), 0);
  assert.equal(calls.findLatestIndex, 1, 'pausado congela novas buscas');

  cfg.syncPaused = false;
  assert.equal(await coordinator.syncNow(), 0);
  assert.equal(calls.findLatestIndex, 2, 'retomada volta ao fluxo');
  assert.equal(coordinator.syncInfo().pausado, false);
});

// --- SyncJobService opening gates ---

const JOBS_ROOT = 'C:\\SyncRoot';

function jobsSnapshot() {
  const entry = (p, overrides = {}) => ({ path: p, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides });
  const base = (p) => entry(p, { localBase: { size: 10, mtimeMs: 100 }, remoteBase: { size: 10, mtimeMs: 100 } });
  return {
    syncRootPath: JOBS_ROOT,
    indexRevision: 3,
    remoteEntries: [entry('a.txt')],
    localEntries: [entry('a.txt', { size: 20, mtimeMs: 200 })],
    baseEntries: [base('a.txt')],
    probes: [{ path: 'a.txt', exists: true, isPlaceholder: false }],
  };
}

function makeJobs(pausedRef) {
  let snapshotCalls = 0;
  const uploads = [];
  const jobs = new SyncJobService({
    getSnapshot: async () => { snapshotCalls++; return jobsSnapshot(); },
    uploadLocal: async (relativePath) => { uploads.push(relativePath); return { ok: true }; },
    getPlaceholder: async (relativePath) => ({ path: relativePath, exists: true, isPlaceholder: false }),
    hydratePlaceholder: async () => { throw new Error('must not hydrate'); },
    isSyncPaused: () => pausedRef.value === true,
  });
  return { jobs, uploads, snapshotCalls: () => snapshotCalls };
}

test('jobs: pausa global bloqueia preview/start com sync-paused tipado e sem snapshot', async () => {
  const pausedRef = { value: true };
  const { jobs, snapshotCalls } = makeJobs(pausedRef);
  try {
    await assert.rejects(
      () => jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      (error) => error.code === 'sync-paused',
    );
    assert.equal(snapshotCalls(), 0, 'preview pausado não toca snapshot');

    const dryRun = await jobs.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    assert.equal(dryRun.status, 'ready', 'dry-run classificatório segue disponível pausado');
  } finally {
    await jobs.shutdown();
  }
});

test('jobs: start pausado não cria job nem valida snapshot; retomada conclui', async () => {
  const pausedRef = { value: false };
  const { jobs, uploads, snapshotCalls } = makeJobs(pausedRef);
  try {
    const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    assert.equal(preview.status, 'ready');
    const callsAfterPreview = snapshotCalls();

    pausedRef.value = true;
    await assert.rejects(
      () => jobs.start(preview.planId, preview.planRevision),
      (error) => error.code === 'sync-paused',
    );
    assert.equal(snapshotCalls(), callsAfterPreview, 'start pausado não chama getSnapshot');

    pausedRef.value = false;
    const started = await jobs.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started');
    let job = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      job = jobs.getStatus(started.jobId);
      if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.state, 'completed');
    assert.deepEqual(uploads, ['a.txt']);
  } finally {
    await jobs.shutdown();
  }
});
