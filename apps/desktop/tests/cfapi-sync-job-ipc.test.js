'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { CfApiRuntime } = require('../src/main/cfapi-runtime');
const { SyncJobService } = require('../src/cfapi/sync-jobs');
const { indexNodeVersionToken } = require('../src/index-store/version');
const diskMaterialize = require('../src/main/cfapi-materialize');

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

function loadSystemActions(t) {
  const systemActionsPath = path.join(__dirname, '../src/main/ipc/system-actions.js');
  const originalLoad = Module._load;
  const mockElectron = { app: {}, dialog: {}, shell: {} };
  delete require.cache[systemActionsPath];
  Module._load = function(request) {
    if (request === 'electron') return mockElectron;
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[systemActionsPath];
  });
  return require(systemActionsPath);
}

test('sync job IPC handlers forward preview/start/status/cancel and validate start revisions', async (t) => {
  const actions = loadSystemActions(t);
  const calls = [];
  const runtime = {
    async previewDriveSync(request) { calls.push(['preview', request]); return { status: 'busy' }; },
    async previewDriveSyncDryRun(request) { calls.push(['dry-run', request]); return { status: 'ready', items: [{ path: 'file.txt', status: 'upload-eligible', reason: 'local-only-change' }] }; },
    async startDriveSyncJob(planId, planRevision) { calls.push(['start', planId, planRevision]); return { status: 'started', jobId: 'job-1' }; },
    getDriveSyncJob(jobId) { calls.push(['status', jobId]); return { jobId, state: 'running', bytesDone: 2, bytesTotal: 10 }; },
    cancelDriveSyncJob(jobId) { calls.push(['cancel', jobId]); return { jobId, state: 'cancelling' }; },
  };
  const ctx = { bootstrap: { getCfApiRuntime: () => runtime } };
  const request = { direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['docs/a.bin'] }, hydrate: true };

  assert.deepEqual(await actions.handlePreviewDriveSync(ctx, request), { status: 'busy' });
  const dryRunRequest = { ...request, dryRun: true };
  assert.deepEqual(await actions.handlePreviewDriveSync(ctx, dryRunRequest), {
    status: 'ready', items: [{ path: 'file.txt', status: 'upload-eligible', reason: 'local-only-change' }],
  });
  assert.deepEqual(await actions.handleStartDriveSyncJob(ctx, { planId: 'plan-1', planRevision: 3 }), { status: 'started', jobId: 'job-1' });
  assert.deepEqual(await actions.handleGetDriveSyncJob(ctx, 'job-1'), { jobId: 'job-1', state: 'running', bytesDone: 2, bytesTotal: 10 });
  assert.deepEqual(await actions.handleCancelDriveSyncJob(ctx, 'job-1'), { jobId: 'job-1', state: 'cancelling' });
  await assert.rejects(() => actions.handleStartDriveSyncJob(ctx, { planId: 'bad', planRevision: '3' }), /Plano de sincronização inválido/);
  assert.deepEqual(calls, [
    ['preview', request],
    ['dry-run', { direction: request.direction, scope: request.scope, hydrate: request.hydrate }],
    ['start', 'plan-1', 3], ['status', 'job-1'], ['cancel', 'job-1'],
  ]);
});

test('syncDriveScope executa jobs bidirecionais somente no caminho selecionado', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  const previews = [];
  runtime._contextPathLock = { run: async (_path, operation) => operation() };
  const starts = [];
  let nextJob = 0;
  runtime._running = true;
  runtime._syncJobs = {};
  runtime._cfg = { syncRootPath: 'C:\\SyncRoot' };
  runtime._engine = { index: { get: (key) => key === '/docs/2026' ? { type: 'dir' } : null } };
  runtime.previewDriveSync = async (request) => {
    previews.push(request);
    return {
      status: 'ready',
      planId: `plan-${previews.length}`,
      planRevision: previews.length,
      eligibleItems: 1,
      plan: { items: [{ status: request.direction === 'local-to-cloud' ? 'upload-eligible' : 'download-placeholder-eligible' }] },
    };
  };
  runtime.startDriveSyncJob = async (planId, planRevision) => {
    starts.push([planId, planRevision]);
    return { status: 'started', jobId: `job-${++nextJob}` };
  };
  runtime.getDriveSyncJob = (jobId) => ({
    jobId,
    state: 'completed',
    finishedItems: 1,
    items: [{ state: 'done' }],
  });

  const result = await runtime.syncDriveScope('docs\\2026');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'syncFolder');
  assert.equal(result.path, 'docs/2026');
  assert.deepEqual(previews.map((request) => request.direction), ['local-to-cloud', 'cloud-to-local']);
  assert.ok(previews.every((request) => request.scope.kind === 'selected'
    && request.scope.paths.length === 1 && request.scope.paths[0] === 'docs/2026' && request.hydrate === false));
  assert.deepEqual(starts, [['plan-1', 1], ['plan-2', 2]]);
  assert.deepEqual(result.directions.map((item) => item.state), ['completed', 'completed']);
});

test('syncDriveScope reports partial conflicts without claiming success', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._running = true;
  runtime._syncJobs = {};
  runtime._cfg = { syncRootPath: 'C:\\SyncRoot' };
  runtime._contextPathLock = { run: async (_path, operation) => operation() };
  runtime._engine = { index: { get: (key) => key === '/docs' ? { type: 'dir' } : null } };
  runtime.previewDriveSync = async (request) => ({
    status: 'ready',
    planId: request.direction,
    planRevision: 1,
    eligibleItems: 0,
    plan: { items: [{ status: 'conflict' }] },
  });
  const result = await runtime.syncDriveScope('docs');
  assert.equal(result.ok, false);
  assert.deepEqual(result.directions.map((item) => item.state), ['partial', 'partial']);
  assert.deepEqual(result.directions.map((item) => item.conflicts), [1, 1]);
});

test('syncDriveScope rejects files before creating a sync plan', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._cfg = { syncRootPath: 'C:\\SyncRoot' };
  runtime._contextPathLock = { run: async (_path, operation) => operation() };
  runtime._engine = { index: { get: () => ({ type: 'file' }) } };
  let previews = 0;
  runtime.previewDriveSync = async () => { previews++; throw new Error('must not preview'); };
  await assert.rejects(() => runtime.syncDriveScope('docs/file.txt'), /requer uma pasta valida/);
  assert.equal(previews, 0);
});

test('runtime local adapter forwards only a confirmed ordinary file as isPlaceholder:false', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._running = true;
  runtime._cfg = { syncRootPath: 'C:\\SyncRoot' };
  let metadata = { exists: true, isPlaceholder: true, hydrated: true };
  const events = [];
  runtime._manager = { async sendCommand(command) { assert.equal(command.action, 'getPlaceholderInfo'); return metadata; } };
  runtime._lifecycle = { async handlePeriodicEvent(event) { events.push(event); return true; } };

  assert.deepEqual(await runtime._dispatchSyncJobUpload('file.txt', 'create'), { ok: false, error: 'ordinary-local-metadata-unconfirmed' });
  assert.deepEqual(events, [], 'placeholder upload must not enter lifecycle');
  metadata = { exists: false, isPlaceholder: false, hydrated: false };
  assert.deepEqual(await runtime._dispatchSyncJobUpload('file.txt', 'create'), { ok: false, error: 'local-path-vanished' });
  assert.deepEqual(events, [], 'vanished path must not enter lifecycle');
  metadata = { exists: true, isPlaceholder: false, hydrated: false };
  const expectedVersion = `tv1:${'b'.repeat(64)}`;
  assert.deepEqual(await runtime._dispatchSyncJobUpload('file.txt', 'change', expectedVersion), { ok: true });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'change');
  assert.equal(events[0].isPlaceholder, false);
  assert.equal(events[0].expectedIndexVersion, expectedVersion);
  assert.equal(events[0].path, 'C:/SyncRoot/file.txt');
});

test('runtime dry-run scans metadata without acquiring lifecycle exclusivity or mutating CFAPI', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  let exclusiveCalls = 0;
  let scanCalls = 0;
  let sidecarCalls = 0;
  const originalScan = diskMaterialize.scanDiskEntries;
  diskMaterialize.scanDiskEntries = async () => { scanCalls++; return []; };
  runtime._running = true;
  runtime._starting = false;
  runtime._bootDiscoveryPromise = null;
  runtime._cfg = { syncRootPath: 'C:\\SyncRoot' };
  runtime._remoteSyncIndexCache = null;
  runtime._manager = { async sendCommand() { sidecarCalls++; return null; } };
  runtime._lifecycle = { async runExclusiveScan() { exclusiveCalls++; throw new Error('dry-run must not enter lifecycle'); } };
  runtime._journal = { list: () => [] };
  runtime._engine = {
    tg: { peer: {}, async findLatestIndex() { return { msgId: 4, data: { nodes: [] } }; } },
    config: { lastBackupMsgId: 3 },
    _masterKey: Buffer.alloc(32, 1),
    vaultStatus: () => 'desbloqueado',
    index: { revision: () => 1, allNodes: () => [] },
    syncCoordinator: { readBase() { return null; } },
  };
  try {
    const result = await runtime._buildSyncPlannerSnapshot({ direction: 'local-to-cloud', scope: { kind: 'all' } }, true);
    assert.equal(result.localEntries.length, 0);
    assert.equal(result.placeholderCreateAtomic, false);
    assert.equal(scanCalls, 1);
    assert.equal(exclusiveCalls, 0);
    assert.equal(sidecarCalls, 0, 'empty metadata scan requires no follow-up CFAPI reads');
  } finally {
    diskMaterialize.scanDiskEntries = originalScan;
  }
});

test('runtime reads latest Telegram index into memory without applying it to local IndexStore', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  const localNode = { path: '/docs/file.bin', type: 'file', size: 10, mtime: 100, fileId: 'local-stale', parts: [] };
  const latestRemoteNode = { path: '/docs/file.bin', type: 'file', size: 30, mtime: 300, fileId: 'telegram-latest', parts: [] };
  const localNodes = new Map([[localNode.path, localNode]]);
  const calls = [];
  runtime._remoteSyncIndexCache = null;
  runtime._engine = {
    tg: {
      peer: {},
      async findLatestIndex(knownMsgId, key) {
        calls.push({ knownMsgId, key });
        return { msgId: 44, data: { nodes: [latestRemoteNode] } };
      },
    },
    config: { lastBackupMsgId: 43 },
    _masterKey: Buffer.alloc(32, 9),
    vaultStatus: () => 'desbloqueado',
    index: { nodes: localNodes },
    syncCoordinator: { readBase() { assert.fail('changed remote index should be returned in memory'); } },
  };

  const remote = await runtime._fetchSyncJobRemoteIndexSnapshot();
  assert.deepEqual(remote.nodes, [latestRemoteNode]);
  assert.equal(remote.msgId, 44);
  assert.deepEqual(calls, [{ knownMsgId: 43, key: runtime._engine._masterKey }]);
  assert.equal(localNodes.get(localNode.path), localNode, 'remote refresh must not replace or persist the local IndexStore');
  assert.equal(localNode.fileId, 'local-stale');
});

test('remote-only change absent from local IndexStore becomes a conflict before any local PUT', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  const localNode = { path: '/remote.bin', type: 'file', size: 10, mtime: 100, fileId: 'local-old', parts: [] };
  const remoteOld = { path: '/remote.bin', type: 'file', size: 10, mtime: 100, fileId: 'remote-old', parts: [] };
  let remoteCurrent = remoteOld;
  let latestLookupCount = 0;
  let releaseLatest;
  const latestGate = new Promise((resolve) => { releaseLatest = resolve; });
  runtime._remoteSyncIndexCache = null;
  runtime._engine = {
    tg: {
      peer: {},
      async findLatestIndex(knownMsgId) {
        latestLookupCount++;
        if (latestLookupCount === 1) return { msgId: 44, data: { nodes: [remoteOld] } };
        if (latestLookupCount === 2) return { msgId: 44, same: true };
        if (latestLookupCount === 3) {
          await latestGate;
          return { msgId: 45, data: { nodes: [remoteCurrent] } };
        }
        throw new Error(`unexpected remote lookup ${knownMsgId}`);
      },
    },
    config: { lastBackupMsgId: 43 },
    _masterKey: Buffer.alloc(32, 7),
    vaultStatus: () => 'desbloqueado',
    index: { revision: () => 1, allNodes: () => [localNode], getNode: (k) => (k === localNode.path ? localNode : undefined) },
    syncCoordinator: { readBase() { assert.fail('in-memory cache should satisfy same result'); } },
  };
  const remoteEntry = (node) => ({
    path: node.path, type: 'file', exists: true, size: node.size, mtimeMs: node.mtime,
    fileId: node.fileId, remoteVersion: indexNodeVersionToken(node), metadataKnown: true,
  });
  const localEntry = { path: 'remote.bin', type: 'file', exists: true, size: 20, mtimeMs: 200, metadataKnown: true };
  const baseEntry = {
    path: 'remote.bin', type: 'file', exists: true, size: 10, mtimeMs: 100, fileId: 'remote-old',
    localBase: { size: 10, mtimeMs: 100 }, remoteBase: { size: 10, mtimeMs: 100 },
  };
  const probe = { path: 'remote.bin', exists: true, isPlaceholder: false, hydrated: true };
  let uploads = 0;
  const service = new SyncJobService({
    async getSnapshot() {
      const remote = await runtime._fetchSyncJobRemoteIndexSnapshot();
      return {
        syncRootPath: 'C:\\SyncRoot', indexRevision: runtime._engine.index.revision() + remote.msgId,
        remoteEntries: remote.nodes.map(remoteEntry), localEntries: [localEntry], baseEntries: [baseEntry], probes: [probe],
      };
    },
    async uploadLocal() { uploads++; return { ok: true }; },
    async getPlaceholder() { return probe; },
    async hydratePlaceholder() { assert.fail('local-to-cloud job must not hydrate'); },
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['remote.bin'] } });
  assert.equal(preview.eligibleItems, 1);
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => latestLookupCount === 3));
  remoteCurrent = { path: '/remote.bin', type: 'file', size: 30, mtime: 300, fileId: 'telegram-new', parts: [] };
  releaseLatest();
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'partial'));
  const job = service.getStatus(started.jobId);
  assert.equal(job.items[0].state, 'conflict');
  assert.equal(uploads, 0, 'fresh Telegram-only change must stop the PUT');
  assert.equal(runtime._engine.index.getNode(localNode.path), localNode, 'refresh must leave local IndexStore untouched');
});

test('unavailable Telegram index refresh fails preview closed and dispatches no transfer', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._remoteSyncIndexCache = null;
  runtime._engine = {
    tg: { peer: {}, async findLatestIndex() { throw new Error('fake-remote-index-unavailable'); } },
    config: { lastBackupMsgId: 43 },
    _masterKey: Buffer.alloc(32, 7),
    vaultStatus: () => 'desbloqueado',
    syncCoordinator: { readBase() { return null; } },
  };
  let uploads = 0;
  const service = new SyncJobService({
    async getSnapshot() { return runtime._fetchSyncJobRemoteIndexSnapshot(); },
    async uploadLocal() { uploads++; return { ok: true }; },
    async getPlaceholder() { return null; },
    async hydratePlaceholder() {},
  });
  await assert.rejects(
    () => service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
    /fake-remote-index-unavailable/,
  );
  assert.equal(uploads, 0);
});

test('runtime cloud adapter hydrates only a confirmed placeholder and delegates bytes to sidecar', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._running = true;
  let metadata = { exists: true, isPlaceholder: true, hydrated: false };
  runtime._manager = { async sendCommand(command) { assert.equal(command.action, 'getPlaceholderInfo'); return metadata; } };
  const sent = [];
  const folderStates = [];
  runtime._folderStatus = { setFileState: (...args) => folderStates.push(args) };
  await runtime._hydrateSyncJobPlaceholder('remote.bin', async (command) => { sent.push(command); return {}; });
  assert.deepEqual(sent, [{ action: 'hydratePlaceholder', path: 'remote.bin' }]);
  assert.deepEqual(folderStates, [['remote.bin', 'pinned']]);

  metadata = { exists: true, isPlaceholder: false, hydrated: true };
  sent.length = 0;
  await assert.rejects(() => runtime._hydrateSyncJobPlaceholder('ordinary.bin', async (command) => { sent.push(command); return {}; }), /precondition/);
  assert.deepEqual(sent, [], 'ordinary files must never be sent to hydratePlaceholder');
});

test('main IPC registry exposes all four sync-job handler routes', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/ipc/ipc-handlers.js'), 'utf8');
  for (const channel of ['previewDriveSync', 'startDriveSyncJob', 'getDriveSyncJob', 'cancelDriveSyncJob']) {
    assert.match(source, new RegExp(`register\\('${channel}'`), `missing IPC route ${channel}`);
  }
});

test('preload exposes all four sync-job invoke channels', async (t) => {
  const preloadPath = path.join(__dirname, '../preload.js');
  const originalLoad = Module._load;
  let exposed;
  const calls = [];
  const renderer = {
    invoke(channel, ...args) { calls.push([channel, ...args]); return Promise.resolve({ ok: true, data: { status: 'busy' } }); },
    send() {}, on() {}, removeListener() {},
  };
  const mockElectron = {
    contextBridge: { exposeInMainWorld(name, api) { exposed = { name, api }; } },
    ipcRenderer: renderer,
    webUtils: { getPathForFile: () => '' },
  };
  delete require.cache[preloadPath];
  Module._load = function(request) {
    if (request === 'electron') return mockElectron;
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[preloadPath];
  });
  require(preloadPath);
  assert.equal(exposed.name, 'api');
  assert.equal(typeof exposed.api.previewDriveSync, 'function');
  assert.equal(typeof exposed.api.startDriveSyncJob, 'function');
  assert.equal(typeof exposed.api.getDriveSyncJob, 'function');
  assert.equal(typeof exposed.api.cancelDriveSyncJob, 'function');
  await exposed.api.previewDriveSync({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  await exposed.api.startDriveSyncJob({ planId: 'p', planRevision: 2 });
  await exposed.api.getDriveSyncJob('j');
  await exposed.api.cancelDriveSyncJob('j');
  assert.deepEqual(calls.map(([channel]) => channel), [
    'previewDriveSync', 'startDriveSyncJob', 'getDriveSyncJob', 'cancelDriveSyncJob',
  ]);
});

test('FilesView sends selected/all preview intent, explicit hydrate, and starts only the displayed plan', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => `${value} B` } },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Map,
    Set,
    Date,
    document: { createElement: () => ({ textContent: '', className: '', append() {}, replaceChildren() {}, classList: { add() {}, remove() {} } }) },
    console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const calls = [];
  const localRadio = { value: 'local-to-cloud', checked: false };
  const cloudRadio = { value: 'cloud-to-local', checked: true };
  const hydrateInput = { checked: true };
  const button = { disabled: false, textContent: '', setAttribute() {} };
  view._dom = {
    byId(selector) {
      if (selector.includes('input[name="drive-sync-direction"]')) return cloudRadio;
      if (selector === 'drive-sync-hydrate') return hydrateInput;
      if (selector === 'btn-preview-drive-sync' || selector === 'btn-start-drive-sync') return button;
      return null;
    },
    query(selector) {
      return selector.includes('drive-sync-direction') ? cloudRadio : null;
    },
    setText() {},
    toggleHidden() {},
  };
  view._ipc = { raw: {
    async previewDriveSync(request) {
      calls.push(['preview', request]);
      return { ok: true, data: {
        status: 'ready', planId: 'plan', planRevision: 9, expiresAt: Date.now() + 60_000,
        direction: 'cloud-to-local', scope: request.scope, hydrate: true, eligibleItems: 1, eligibleBytes: 10,
        plan: { version: 1, indexRevision: 3, items: [] },
      } };
    },
    async startDriveSyncJob(payload) { calls.push(['start', payload]); return { ok: true, data: { status: 'started', jobId: 'job' } }; },
  } };
  view._renderDriveSyncPreview = () => {};
  view._pollDriveSyncJob = async () => {};
  view._driveSyncScope = { kind: 'selected', paths: ['/docs/a.bin'] };
  const request = view._driveSyncRequest();
  assert.equal(request.direction, 'cloud-to-local');
  assert.equal(request.scope.kind, 'selected');
  assert.deepEqual(Array.from(request.scope.paths), ['/docs/a.bin']);
  assert.equal(request.hydrate, true);
  await view._previewDriveSync();
  assert.equal(calls[0][0], 'preview');
  assert.equal(JSON.stringify(calls[0][1]), JSON.stringify(request));
  assert.equal(view._driveSyncPreview.planRevision, 9);
  await view._startDriveSyncJob();
  assert.equal(calls[1][0], 'start');
  assert.equal(JSON.stringify(calls[1][1]), JSON.stringify({ planId: 'plan', planRevision: 9 }));
  assert.equal(view._driveSyncJobId, 'job');
  assert.equal(view._driveSyncJobActive, true);
});
test('FilesView via Object.create renders selective preview and starts plan without constructor fields', async () => {
  const helpersSource = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-helpers.js'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => `${value} B` } },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Map,
    Set,
    Date,
    document: {
      createElement: () => ({
        textContent: '', className: '', dataset: {}, checked: false, indeterminate: false,
        append() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {},
        classList: { add() {}, remove() {}, toggle() {} },
      }),
    },
    console,
  };
  vm.runInNewContext(helpersSource, context, { filename: 'files-helpers.js' });
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const calls = [];
  const localRadio = { value: 'local-to-cloud', checked: true };
  const button = { disabled: false, textContent: '', setAttribute() {}, removeAttribute() {} };
  const itemHost = { children: [], replaceChildren() { this.children = []; }, append(node) { this.children.push(node); } };
  view._dom = {
    byId(selector) {
      if (selector === 'drive-sync-preview-items') return itemHost;
      if (selector === 'drive-sync-hydrate') return { checked: false };
      if (selector === 'btn-preview-drive-sync' || selector === 'btn-start-drive-sync' || selector === 'btn-close-drive-sync' || selector === 'btn-cancel-drive-sync') return button;
      return null;
    },
    query(selector) {
      return selector.includes('drive-sync-direction') ? localRadio : null;
    },
    queryAll() { return []; },
    setText() {},
    toggleHidden() {},
  };
  view._ipc = { raw: {
    async previewDriveSync(request) {
      calls.push(['preview', request]);
      return { ok: true, data: {
        status: 'ready', planId: 'plan-2', planRevision: 4, expiresAt: Date.now() + 60_000,
        direction: 'local-to-cloud', scope: request.scope, hydrate: false, eligibleItems: 2, eligibleBytes: 30,
        plan: { version: 1, indexRevision: 3, items: [
          { path: 'Docs/a.pdf', type: 'file', status: 'upload-eligible', reason: '', size: 10 },
          { path: 'Docs/b.pdf', type: 'file', status: 'upload-eligible', reason: '', size: 20 },
        ] },
      } };
    },
    async startDriveSyncJob(payload) { calls.push(['start', payload]); return { ok: true, data: { status: 'started', jobId: 'job-2' } }; },
  } };
  view._pollDriveSyncJob = async () => {};
  view._driveSyncScope = { kind: 'all' };
  view._driveSyncJobActive = false;
  // _driveSyncExcludedPaths intentionally never initialized: no constructor ran.
  await view._previewDriveSync();
  assert.equal(calls[0][0], 'preview');
  assert.ok(itemHost.children.length > 0, 'selective preview rendered without constructor fields');
  await view._startDriveSyncJob();
  assert.equal(calls[1][0], 'start');
  assert.equal(JSON.stringify(calls[1][1]), JSON.stringify({ planId: 'plan-2', planRevision: 4 }));
  assert.equal(view._driveSyncJobActive, true);
});

test('FilesView reports partial context sync as an error instead of success', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: { televault: { fileContextAction: async () => ({
      ok: false, action: 'syncFolder', directions: [{ state: 'partial', conflicts: 1, errors: 0 }],
    }) } },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const errors = [];
  const successes = [];
  view._toast = { show: (message, isError) => errors.push({ message, isError }) };
  view._showFileToast = (message) => successes.push(message);
  view._ipc = { raw: {} };

  await view._executeContextAction({ path: 'docs', type: 'dir', name: 'Docs' }, 'syncFolder');
  const failures = errors.filter((item) => item.isError);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /pendências/);
  assert.ok(errors.some((item) => /em andamento/.test(item.message) && !item.isError));
  assert.deepEqual(successes, []);
});

test('FilesView never falls back from folder sync to a global sync command', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const calls = [];
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: { televault: null },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._toast = { show: (message, isError) => calls.push(['toast', message, isError]) };
  view._ipc = { raw: {}, call: async (...args) => { calls.push(['ipc', ...args]); return {}; } };

  await view._executeContextAction({ path: 'docs', type: 'dir', name: 'Docs' }, 'syncFolder');
  assert.equal(calls.filter((call) => call[0] === 'ipc').length, 0);
  assert.equal(calls[0][0], 'toast');
  assert.ok(calls.some((call) => call[0] === 'toast' && call[2] === true));
});

test('FilesView navigates to a shell-selected folder, expands its ancestors and selects it', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {}, CSS: { escape: (value) => value },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const rendered = [];
  const row = { scrollIntoView() {}, querySelector: () => ({ focus() {} }) };
  view._ipc = { call: async (_target, channel, dir) => {
    assert.equal(channel, 'listarArquivos');
    assert.equal(dir, '/Docs');
    return { path: '/Docs', entries: [{ path: '/Docs/2026', type: 'dir' }] };
  } };
  view._dom = {
    setText() {},
    query: (selector) => { rendered.push(selector); return row; },
  };
  view._entries = [];
  view._currentDir = '/';
  view._listingError = null;
  view._selectedPaths = new Set();
  view._expandedFolders = new Set();
  view._cancelThumbnailRequests = () => {};
  view._syncSelectionBar = () => {};
  view._renderBreadcrumb = () => {};
  view._renderFolderTree = () => {};
  view._renderEntries = () => {};
  view._showFileToast = (message) => { throw new Error(message); };

  await view.navigateToPath('Docs\\\\2026');
  assert.equal(view._currentDir, '/Docs');
  assert.ok(view._selectedPaths.has('/Docs/2026'));
  assert.ok(view._expandedFolders.has('/Docs'));
  assert.ok(view._expandedFolders.has('/Docs/2026'));
  assert.ok(rendered.includes('[data-path="/Docs/2026"]'));
});

test('FilesView does not select stale entries when shell navigation cannot refresh the parent', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {}, CSS: { escape: (value) => value },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._ipc = { call: async () => null };
  view._dom = { setText() {}, query: () => null };
  view._entries = [{ path: '/Docs/2026', type: 'dir' }];
  view._currentDir = '/';
  view._listingError = null;
  view._selectedPaths = new Set();
  view._expandedFolders = new Set();
  view._cancelThumbnailRequests = () => {};
  view._syncSelectionBar = () => {};
  view._renderBreadcrumb = () => {};
  view._renderFolderTree = () => {};
  view._renderEntries = () => {};
  const messages = [];
  view._showFileToast = (message) => messages.push(message);

  await view.navigateToPath('Docs/2026');
  assert.equal(view._selectedPaths.size, 0);
  assert.ok(messages.length === 0, 'listing failure is already rendered by load()');
});

test('FilesView nao finge abrir no Explorador quando o IPC da acao nao existe', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: { televault: null },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const calls = [];
  view._toast = { show: (message, isError) => calls.push({ message, isError }) };
  view._ipc = { raw: {}, call: async () => { assert.fail('nao deve executar fallback local'); } };
  view.load = async () => { assert.fail('nao deve navegar no app como se fosse Explorer'); };
  view._openFile = async () => { assert.fail('nao deve abrir conteudo como se fosse Explorer'); };

  await view._executeContextAction({ path: 'docs', type: 'dir', name: 'Docs' }, 'openInExplorer');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].isError, true);
});

test('FilesView discards stale listings when shell navigation races with screen activation refresh', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {}, CSS: { escape: (value) => value },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  let releaseStale;
  const staleListing = new Promise((resolve) => { releaseStale = resolve; });
  view._ipc = { call: async (_target, _channel, dir) => {
    if (dir === '/') return staleListing;
    return { path: '/Projetos', entries: [{ path: '/Projetos/Relat\\u00f3rios', type: 'dir' }] };
  } };
  view._dom = {
    setText() {},
    query: () => ({ scrollIntoView() {}, querySelector: () => ({ focus() {} }) }),
  };
  view._entries = [];
  view._currentDir = '/';
  view._listingError = null;
  view._selectedPaths = new Set();
  view._expandedFolders = new Set();
  view._cancelThumbnailRequests = () => {};
  view._syncSelectionBar = () => {};
  view._renderBreadcrumb = () => {};
  view._renderFolderTree = () => {};
  view._renderEntries = () => {};
  view._showFileToast = (message) => { throw new Error(message); };

  const staleRefresh = view.load('/');
  await view.navigateToPath('Projetos/Relat\\u00f3rios');
  releaseStale({ path: '/', entries: [{ path: '/stale', type: 'dir' }] });
  await staleRefresh;

  assert.equal(view._currentDir, '/Projetos');
  assert.ok(view._selectedPaths.has('/Projetos/Relat\\u00f3rios'));
  assert.ok(view._expandedFolders.has('/Projetos/Relat\\u00f3rios'));
  assert.ok(!view._entries.some((entry) => entry.path === '/stale'));
});

test('FilesView exige confirmacao explicita antes de excluir pasta e atualiza a listagem', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const prompts = [];
  const actions = [];
  const messages = [];
  let reloads = 0;
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {
      confirm: (message) => { prompts.push(message); return true; },
      televault: { fileContextAction: async (payload) => { actions.push(payload); return { ok: true, data: { ok: true } }; } },
    },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._toast = { show: (message, isError) => messages.push({ message, isError }) };
  view._showFileToast = (message) => messages.push({ message, isError: false });
  view._ipc = { raw: {} };
  view._currentDir = '/';
  view.load = async () => { reloads++; };

  await view._executeContextAction({ path: '/docs', type: 'dir', name: 'Docs' }, 'deleteItem');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /todos os seus descendentes/);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'deleteItem');
  assert.equal(reloads, 1);
  assert.ok(messages.some((item) => /excluído do cofre/.test(item.message)));
});

test('FilesView cancela exclusao sem chamar IPC quando confirmacao e recusada', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  let actions = 0;
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {
      confirm: () => false,
      televault: { fileContextAction: async () => { actions++; return { ok: true }; } },
    },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._toast = { show() {} };
  view._showFileToast = () => {};
  view._ipc = { raw: {} };

  await view._executeContextAction({ path: '/docs/a.txt', type: 'file', name: 'a.txt' }, 'deleteItem');
  assert.equal(actions, 0);
});

test('CfApiRuntime deleteDriveItem serializa DELETE remoto e reconcilia placeholders antes de concluir', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  let nodes = [
    { path: '/docs', type: 'dir' },
    { path: '/docs/a.txt', type: 'file', size: 1, parts: [] },
  ];
  const calls = [];
  runtime._cfg = { syncRootPath: 'C:\\\\SyncRoot' };
  runtime._engine = {
    index: {
      get: (key) => nodes.find((node) => node.path === key),
      allNodes: () => nodes,
    },
  };
  runtime._contextPathLock = { run: async (relPath, operation) => { calls.push('lock:' + relPath); return operation(); } };
  runtime._running = true;
  runtime._manager = {};
  runtime._journal = { list: () => [] };
  runtime._reconciler = {
    reconcile: async (entries) => { calls.push('reconcile:' + entries.length); },
  };

  const result = await runtime.deleteDriveItem('docs', async () => {
    calls.push('remote-delete');
    nodes = [];
  });
  assert.deepEqual(calls, ['lock:docs', 'remote-delete', 'reconcile:0']);
  assert.equal(result.ok, true);
  assert.equal(result.itemType, 'dir');
  assert.equal(result.deletedCount, 2);
  assert.equal(result.retainedLocalCount, 0);
});

test('CfApiRuntime deleteDriveItem reports local dirty placeholders preserved by reconciliation', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  const nodes = [{ path: '/docs', type: 'dir' }, { path: '/docs/a.txt', type: 'file' }];
  runtime._cfg = { syncRootPath: 'C:\\\\SyncRoot' };
  runtime._engine = { index: { get: (key) => nodes.find((node) => node.path === key), allNodes: () => nodes } };
  runtime._contextPathLock = { run: async (_path, operation) => operation() };
  runtime._running = true;
  runtime._manager = {};
  runtime._journal = { list: () => [{ path: 'docs/a.txt', inSync: false }] };
  runtime._reconciler = { reconcile: async () => {} };

  const result = await runtime.deleteDriveItem('docs', async () => {});
  assert.equal(result.ok, false);
  assert.equal(result.retainedLocalCount, 1);
});

test('FilesView copia caminho completo e reporta falha da clipboard', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const copied = [];
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {},
    navigator: { clipboard: { writeText: async (value) => { copied.push(value); } } },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const messages = [];
  view._showFileToast = (message) => messages.push(message);

  await view._copyText('C:\\\\SyncRoot\\\\docs\\\\a.txt');
  assert.deepEqual(copied, ['C:\\\\SyncRoot\\\\docs\\\\a.txt']);
  assert.ok(messages[0].includes('a.txt'));

  context.navigator.clipboard.writeText = async () => { throw new Error('clipboard denied'); };
  await view._copyText('C:\\\\SyncRoot\\\\docs');
  assert.match(messages[1], /copiar o caminho/);
});

test('FilesView mostra a causa parcial retornada pela exclusao CFAPI', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const errors = [];
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: {
      confirm: () => true,
      televault: { fileContextAction: async () => ({
        ok: false,
        error: 'Item removido do cofre; 2 itens locais com alteracoes foram preservados para revisao.',
      }) },
    },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._toast = { show: (message, isError) => errors.push({ message, isError }) };
  view._showFileToast = () => assert.fail('exclusao parcial nao pode ser exibida como sucesso');
  view._ipc = { raw: {} };
  view.load = async () => assert.fail('listagem nao deve recarregar apos falha parcial');

  await view._executeContextAction({ path: '/docs', type: 'dir', name: 'Docs' }, 'deleteItem');
  const failures = errors.filter((item) => item.isError);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /2 itens locais/);
});

test('FilesView bloqueia acoes concorrentes no mesmo caminho e mostra estado em andamento', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const actions = [];
  const progress = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    window: { televault: { fileContextAction: async (payload) => { actions.push(payload.action); await hold; return { ok: true }; } } },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._contextActionsInFlight = new Set();
  view._toast = { show: (message) => progress.push(message) };
  view._showFileToast = () => {};
  view._ipc = { raw: {} };
  const entry = { path: '/docs/a.txt', type: 'file', name: 'a.txt' };

  const first = view._executeContextAction(entry, 'pin');
  await new Promise((resolve) => setImmediate(resolve));
  await view._executeContextAction(entry, 'dehydrate');
  assert.deepEqual(actions, ['pin']);
  assert.ok(progress.some((message) => /Executando pin/.test(message)));
  release();
  await first;
  assert.equal(view._contextActionsInFlight.size, 0);
});


test('FilesView menu supports Home and End keyboard navigation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = {
    TeleVaultUI: { Formatters: { bytes: (value) => String(value) + ' B' } },
    document: { activeElement: null },
    window: {},
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, Date, console,
  };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  const focused = [];
  const items = [{ focus: () => focused.push(0) }, { focus: () => focused.push(1) }, { focus: () => focused.push(2) }];
  view._dom = { byId: () => ({ querySelectorAll: () => items }) };

  for (const key of ['Home', 'End']) {
    let prevented = false;
    view._onContextMenuKeyDown({ key, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  }
  assert.deepEqual(focused, [0, 2]);
});

