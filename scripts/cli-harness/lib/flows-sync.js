'use strict';
// Sync lifecycle + cancel flows: real SyncCore over the real SyncJobService,
// with only the snapshot/transfer backend faked (in-memory entries). No
// Electron, no network, no real profile: SyncRoot is a TEMP path string.
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadDesktopModule, waitFor } = require('./paths');

const { SyncJobService } = loadDesktopModule('src/cfapi/sync-jobs');
const { createSyncCore } = loadDesktopModule('src/cli/sync-core');

const TERMINAL_JOB_STATES = new Set(['completed', 'partial', 'failed', 'cancelled']);

function snapshotEntry(filePath, contentHash) {
  return {
    path: filePath,
    type: 'file',
    exists: true,
    size: 128,
    mtimeMs: 1000,
    metadataKnown: true,
    contentHash,
  };
}

function lifecycleSnapshot(syncRoot) {
  return {
    syncRootPath: syncRoot,
    indexRevision: 7,
    remoteEntries: [
      snapshotEntry('conf.bin', 'hash-C'),
      snapshotEntry('same.bin', 'hash-A'),
      snapshotEntry('up.bin', 'hash-A'),
    ],
    localEntries: [
      snapshotEntry('conf.bin', 'hash-B'),
      snapshotEntry('same.bin', 'hash-A'),
      snapshotEntry('up.bin', 'hash-B'),
    ],
    baseEntries: [
      snapshotEntry('conf.bin', 'hash-A'),
      snapshotEntry('same.bin', 'hash-A'),
      snapshotEntry('up.bin', 'hash-A'),
    ],
    // classify() requires a conclusive probe (exists + isPlaceholder boolean);
    // ordinary local files: exists=true, isPlaceholder=false.
    probes: [
      { path: 'conf.bin', exists: true, isPlaceholder: false, hydrated: false },
      { path: 'same.bin', exists: true, isPlaceholder: false, hydrated: false },
      { path: 'up.bin', exists: true, isPlaceholder: false, hydrated: false },
    ],
  };
}

function makeSyncCore({ syncRoot, uploadLocal }) {
  const snapshot = lifecycleSnapshot(syncRoot);
  const uploadCalls = [];
  const service = new SyncJobService({
    getSnapshot: async () => snapshot,
    uploadLocal: async (relativePath, kind, expectedIndexVersion) => {
      uploadCalls.push({ path: relativePath, kind, expectedIndexVersion });
      return uploadLocal(relativePath);
    },
    // _runLocalUpload re-proves ordinary-local before dispatch:
    // exists:true + isPlaceholder:false, else skipped-unknown without sending.
    getPlaceholder: async (relativePath) => ({
      path: relativePath, exists: true, isPlaceholder: false, hydrated: false,
    }),
    hydratePlaceholder: async () => {
      throw new Error('hydrate nao pode ser chamado neste fluxo');
    },
  });
  const runtime = {
    syncRootPath: syncRoot,
    previewDryRun: (request) => service.previewDryRun(request),
    preview: (request) => service.preview(request),
    start: (planId, planRevision) => service.start(planId, planRevision),
    getStatus: (jobId) => service.getStatus(jobId),
    cancel: (jobId) => service.cancel(jobId),
    currentRemoteVersion: async () => snapshot.indexRevision,
    close: () => service.shutdown(),
  };
  const core = createSyncCore({
    runtime,
    probeRootSafety: async () => 'safe-local',
  });
  return { core, service, uploadCalls };
}

async function waitForTerminalStatus(core, jobId) {
  await waitFor(
    () => TERMINAL_JOB_STATES.has(core.status(jobId).state),
    5000,
    'estado terminal do job ' + jobId,
  );
  return core.status(jobId);
}

async function runSyncLifecycle(ctx) {
  const dir = path.join(ctx.tempRoot, 'sync-lifecycle');
  const syncRoot = path.join(dir, 'SyncRoot');
  const { core, uploadCalls } = makeSyncCore({
    syncRoot,
    uploadLocal: async () => ({ ok: true }),
  });
  try {
    const dryRun = await core.previewDryRun({
      syncRoot, direction: 'local-to-cloud', scope: { kind: 'all' },
    });
    assert.equal(dryRun.status, 'ready');
    assert.deepEqual(dryRun.conflicts.map((item) => item.path), ['conf.bin']);
    assert.equal(uploadCalls.length, 0, 'dry-run nunca envia bytes');

    const preview = await core.preview({
      syncRoot, direction: 'local-to-cloud', scope: { kind: 'all' },
    });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.eligibleItems, 1, 'so up.bin pode ser elegivel');
    assert.deepEqual(preview.conflicts.map((item) => item.path), ['conf.bin']);

    const started = await core.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started');
    const jobId = started.jobId;
    const running = core.status(jobId);
    assert.ok(['queued', 'running', 'completed', 'partial'].includes(running.state));

    const finished = await waitForTerminalStatus(core, jobId);
    assert.notEqual(finished.state, 'failed', JSON.stringify(finished.items));
    const stateByPath = new Map(finished.items.map((item) => [item.path, item.state]));
    assert.equal(stateByPath.get('up.bin'), 'done');
    assert.equal(stateByPath.get('conf.bin'), 'conflict');
    assert.equal(stateByPath.get('same.bin'), 'unchanged');
    assert.deepEqual(uploadCalls.map((call) => call.path), ['up.bin']);
    return {
      name: 'sync-lifecycle',
      status: 'PASS',
      counts: {
        dryItems: dryRun.items.length,
        conflicts: preview.conflicts.length,
        eligibleItems: preview.eligibleItems,
        uploads: uploadCalls.length,
        finalState: finished.state,
        items: Object.fromEntries(stateByPath),
      },
    };
  } finally {
    await core.close();
  }
}

async function runSyncCancel(ctx) {
  const dir = path.join(ctx.tempRoot, 'sync-cancel');
  const syncRoot = path.join(dir, 'SyncRoot');
  let releaseUpload = null;
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  const { core, uploadCalls } = makeSyncCore({
    syncRoot,
    uploadLocal: async () => {
      await uploadGate;
      return { ok: true };
    },
  });
  try {
    const preview = await core.preview({
      syncRoot, direction: 'local-to-cloud', scope: { kind: 'all' },
    });
    const started = await core.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started');
    const jobId = started.jobId;
    await waitFor(
      () => {
        const snapshot = core.status(jobId);
        return snapshot.state === 'running' && snapshot.currentPath === 'up.bin';
      },
      5000,
      'job rodando up.bin',
    );
    const cancelling = core.cancel(jobId);
    assert.equal(cancelling.state, 'cancelling', 'cancel em job rodando deve entrar em cancelling');
    releaseUpload();
    const finished = await waitForTerminalStatus(core, jobId);
    assert.ok(
      finished.state === 'cancelled' || finished.state === 'partial',
      'job cancelado nao pode concluir como completed; veio ' + finished.state,
    );
    return {
      name: 'sync-cancel',
      status: 'PASS',
      counts: {
        uploadsStarted: uploadCalls.length,
        cancelSnapshotState: cancelling.state,
        finalState: finished.state,
        upItemState: finished.items.find((item) => item.path === 'up.bin')?.state,
      },
    };
  } finally {
    releaseUpload();
    await core.close();
  }
}

module.exports = { runSyncLifecycle, runSyncCancel };
