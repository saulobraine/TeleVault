'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncCore, SyncCoreBlockedError } = require('../src/cli/sync-core');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = 'C:\\SyncRoot';

function planItem(path, status, overrides = {}) {
  return {
    path,
    type: 'file',
    status,
    reason: overrides.reason ?? 'test-reason',
    size: 10,
    snapshot: {
      remoteFingerprint: 'remote-fingerprint',
      remoteVersion: 'remote-v1',
      localIndexVersion: 'local-v1',
      localFingerprint: 'local-fingerprint',
      baseFingerprint: 'base-fingerprint',
      probe: 'exists=1;placeholder=0',
      ...(overrides.snapshot || {}),
    },
  };
}

function makePlan(overrides = {}) {
  return {
    version: 1,
    direction: overrides.direction ?? 'local-to-cloud',
    scope: overrides.scope ?? { kind: 'all' },
    hydrate: overrides.hydrate ?? false,
    syncRootPath: ROOT,
    indexRevision: overrides.indexRevision ?? 7,
    placeholderCreateAtomic: false,
    scopeFingerprint: '[]',
    scopeMembers: [],
    items: overrides.items ?? [],
  };
}

function fakeJobSnapshot(jobId, overrides = {}) {
  return {
    jobId,
    planId: 'plan-1',
    planRevision: 1,
    direction: 'local-to-cloud',
    scope: { kind: 'all' },
    state: 'running',
    createdAt: 1,
    updatedAt: 2,
    currentPath: 'a.txt',
    totalItems: 1,
    finishedItems: 0,
    bytesDone: 0,
    bytesTotal: 10,
    stalePaths: [],
    items: [{
      path: 'a.txt', direction: 'local-to-cloud', planStatus: 'upload-eligible',
      state: 'running', reason: 'test', attempts: 1, bytesDone: 0, bytesTotal: 10,
    }],
    ...overrides,
  };
}

function makeFakeRuntime(options = {}) {
  const calls = [];
  let planSequence = 0;
  const planItems = options.planItems ?? [planItem('a.txt', 'upload-eligible')];
  const dryRunItems = options.dryRunItems
    ?? planItems.map(({ path, status, reason }) => ({ path, status, reason }));
  const runtime = {
    syncRootPath: options.syncRootPath ?? ROOT,
    calls,
    async previewDryRun(request) {
      calls.push(['previewDryRun', request]);
      return options.dryRunResult ?? { status: 'ready', items: dryRunItems };
    },
    async preview(request) {
      calls.push(['preview', request]);
      if (options.previewResult) return options.previewResult(request);
      planSequence++;
      const plan = makePlan({
        direction: request.direction,
        hydrate: request.hydrate === true,
        scope: request.scope,
        items: planItems,
        indexRevision: options.indexRevision ?? 7,
      });
      const eligible = plan.items.filter((item) => ['upload-eligible', 'download-placeholder-eligible'].includes(item.status));
      return {
        status: 'ready', planId: `plan-${planSequence}`, planRevision: planSequence,
        expiresAt: Date.now() + 60000, direction: plan.direction, scope: plan.scope,
        hydrate: plan.hydrate, eligibleItems: eligible.length,
        eligibleBytes: eligible.reduce((sum, item) => sum + item.size, 0), plan,
      };
    },
    async start(planId, planRevision) {
      calls.push(['start', planId, planRevision]);
      return options.startResult ?? { status: 'started', jobId: 'job-1' };
    },
    getStatus(jobId) {
      calls.push(['status', jobId]);
      return options.statusResult !== undefined ? options.statusResult : fakeJobSnapshot(jobId);
    },
    cancel(jobId) {
      calls.push(['cancel', jobId]);
      return options.cancelResult !== undefined ? options.cancelResult : fakeJobSnapshot(jobId, { state: 'cancelling' });
    },
    async finalize() { calls.push(['finalize']); return { status: 'no-uploads' }; },
    async close() { calls.push(['close']); },
  };
  if (options.remoteVersion !== 'omit') {
    runtime.currentRemoteVersion = async () => {
      calls.push(['currentRemoteVersion']);
      return options.remoteVersion === undefined ? 7 : options.remoteVersion;
    };
  }
  return runtime;
}

function makeCore(runtime, depsOverrides = {}) {
  const deps = { runtime };
  if (!('probeRootSafety' in depsOverrides)) deps.probeRootSafety = async () => 'safe-local';
  Object.assign(deps, depsOverrides);
  return createSyncCore(deps);
}

async function assertBlocked(promise, code) {
  await assert.rejects(promise, (error) => error instanceof SyncCoreBlockedError && error.code === code);
}

function callNames(runtime) {
  return runtime.calls.map(([name]) => name);
}

test('previewDryRun é puro: só classifica, expõe conflitos e nunca inicia job', async () => {
  const runtime = makeFakeRuntime({
    dryRunItems: [
      { path: 'a.txt', status: 'upload-eligible', reason: 'local-changed' },
      { path: 'b.txt', status: 'conflict', reason: 'both-changed' },
    ],
  });
  const core = makeCore(runtime);

  const result = await core.previewDryRun({
    syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: 'true',
  });

  assert.equal(result.status, 'ready');
  assert.deepEqual(result.items.map(({ path, status }) => [path, status]), [
    ['a.txt', 'upload-eligible'], ['b.txt', 'conflict'],
  ]);
  assert.deepEqual(result.conflicts, [{ path: 'b.txt', status: 'conflict', reason: 'both-changed' }]);
  assert.deepEqual(callNames(runtime), ['previewDryRun']);
  assert.equal(runtime.calls[0][1].hydrate, false, 'truthy não-booleano nunca autoriza hydrate');
});

test('previewDryRun falha fechado sem safe-local provado e sem tocar o runtime', async () => {
  for (const probeRootSafety of [
    async () => 'cloud-files',
    async () => 'unknown',
    undefined,
  ]) {
    const runtime = makeFakeRuntime();
    const core = makeCore(runtime, { probeRootSafety });
    await assertBlocked(
      core.previewDryRun({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } }),
      'sync-root-not-safe-local',
    );
    assert.deepEqual(callNames(runtime), []);
  }

  const throwingRuntime = makeFakeRuntime();
  const throwingCore = makeCore(throwingRuntime, {
    probeRootSafety: async () => { throw new Error('probe exploded'); },
  });
  await assertBlocked(
    throwingCore.previewDryRun({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } }),
    'sync-root-not-safe-local',
  );
  assert.deepEqual(callNames(throwingRuntime), []);
});

test('runtime vinculado a outro SyncRoot bloqueia preview antes de qualquer chamada', async () => {
  const runtime = makeFakeRuntime({ syncRootPath: 'C:\\DifferentRoot' });
  const core = makeCore(runtime);

  await assertBlocked(
    core.previewDryRun({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } }),
    'sync-root-mismatch',
  );
  assert.deepEqual(callNames(runtime), []);
});

test('hydrate true fora de cloud-to-local bloqueia preview sem chamar o runtime', async () => {
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime);

  await assertBlocked(
    core.previewDryRun({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: true }),
    'hydrate-requires-cloud-to-local',
  );
  assert.deepEqual(callNames(runtime), []);
});

test('download sem --hydrate explícito é negado por padrão e não toca o runtime', async () => {
  for (const hydrate of [undefined, false, 'true', 1]) {
    const runtime = makeFakeRuntime();
    const core = makeCore(runtime);
    await assertBlocked(
      core.download({ syncRoot: ROOT, scope: { kind: 'all' }, hydrate }),
      'hydrate-explicit-required',
    );
    assert.deepEqual(callNames(runtime), []);
  }
});

test('download com hydrate:true explícito usa cloud-to-local e chega ao start', async () => {
  const runtime = makeFakeRuntime({
    planItems: [planItem('cloud.bin', 'download-placeholder-eligible')],
  });
  const core = makeCore(runtime);

  const result = await core.download({
    syncRoot: ROOT, scope: { kind: 'selected', paths: ['cloud.bin'] }, hydrate: true,
  });

  assert.equal(result.started.status, 'started');
  assert.equal(result.started.jobId, 'job-1');
  const previewCall = runtime.calls.find(([name]) => name === 'preview');
  assert.deepEqual(previewCall[1], {
    direction: 'cloud-to-local',
    scope: { kind: 'selected', paths: ['cloud.bin'] },
    hydrate: true,
  });
  assert.ok(callNames(runtime).includes('start'));
});

test('preview/start/status/cancel percorrem o job e o plano só pode iniciar uma vez', async () => {
  const runtime = makeFakeRuntime({
    planItems: [
      planItem('a.txt', 'upload-eligible'),
      planItem('b.txt', 'conflict', { reason: 'both-changed' }),
    ],
  });
  const core = makeCore(runtime);

  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.planId, 'plan-1');
  assert.equal(preview.eligibleItems, 1);
  assert.deepEqual(preview.conflicts, [{ path: 'b.txt', status: 'conflict', reason: 'both-changed' }]);

  const started = await core.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.equal(core.status('job-1').state, 'running');
  assert.equal(core.cancel('job-1').state, 'cancelling');

  await assertBlocked(core.start(preview.planId, preview.planRevision), 'preview-expired-or-unknown');
  assert.equal(callNames(runtime).filter((name) => name === 'start').length, 1);
});

test('start com plano desconhecido, revisão errada ou expirado nunca chama o runtime', async () => {
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime);
  await assertBlocked(core.start('missing', 1), 'preview-expired-or-unknown');
  assert.deepEqual(callNames(runtime), []);

  const expiredRuntime = makeFakeRuntime({
    previewResult: (request) => ({
      status: 'ready', planId: 'plan-x', planRevision: 9, expiresAt: Date.now() - 1,
      direction: request.direction, scope: request.scope, hydrate: false,
      eligibleItems: 1, eligibleBytes: 10,
      plan: makePlan({ direction: request.direction, items: [planItem('a.txt', 'upload-eligible')] }),
    }),
  });
  const expiredCore = makeCore(expiredRuntime);
  const preview = await expiredCore.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
  await assertBlocked(expiredCore.start(preview.planId, preview.planRevision), 'preview-expired-or-unknown');
  assert.ok(!callNames(expiredRuntime).includes('start'));
});

test('preview ocupado (busy) bloqueia e não registra plano para start', async () => {
  const runtime = makeFakeRuntime({ previewResult: () => ({ status: 'busy' }) });
  const core = makeCore(runtime);

  await assertBlocked(
    core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } }),
    'sync-root-busy',
  );
  await assertBlocked(core.start('anything', 1), 'preview-expired-or-unknown');
  assert.ok(!callNames(runtime).includes('start'));
});

test('start falha fechado sem versão remota atual provada correspondente ao plano', async () => {
  const cases = [
    { options: { remoteVersion: 8 }, code: 'remote-version-changed' },
    { options: { remoteVersion: null }, code: 'remote-version-not-proven' },
    { options: { remoteVersion: '' }, code: 'remote-version-not-proven' },
    { options: { remoteVersion: 'omit' }, code: 'remote-version-not-proven' },
  ];
  for (const { options, code } of cases) {
    const runtime = makeFakeRuntime(options);
    const core = makeCore(runtime);
    const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
    await assertBlocked(core.start(preview.planId, preview.planRevision), code);
    assert.ok(!callNames(runtime).includes('start'), `start não pode ser chamado no caso ${code}`);
  }
});

test('versão remota atual pode vir da porta injetada quando o runtime não a expõe', async () => {
  const runtime = makeFakeRuntime({ remoteVersion: 'omit' });
  const core = makeCore(runtime, { currentRemoteVersion: async () => '7' });

  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await core.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
});

test('plano de download sem remoteVersion provado por item é rejeitado no preview', async () => {
  const runtime = makeFakeRuntime({
    planItems: [planItem('cloud.bin', 'download-placeholder-eligible', { snapshot: { remoteVersion: null } })],
  });
  const core = makeCore(runtime);

  await assertBlocked(
    core.preview({
      syncRoot: ROOT, direction: 'cloud-to-local',
      scope: { kind: 'selected', paths: ['cloud.bin'] }, hydrate: true,
    }),
    'remote-version-not-proven',
  );
  assert.ok(!callNames(runtime).includes('start'));
});

test('status e cancel de job desconhecido são erro visível, nunca null silencioso', async () => {
  const runtime = makeFakeRuntime({ statusResult: null, cancelResult: null });
  const core = makeCore(runtime);

  assert.throws(() => core.status('missing'), (error) => error instanceof SyncCoreBlockedError && error.code === 'job-not-found');
  assert.throws(() => core.cancel('missing'), (error) => error instanceof SyncCoreBlockedError && error.code === 'job-not-found');
});

test('finalize delega ao runtime e falha fechado quando ele não publica', async () => {
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime);
  assert.deepEqual(await core.finalize(), { status: 'no-uploads' });
  assert.ok(callNames(runtime).includes('finalize'));

  const bareRuntime = makeFakeRuntime();
  delete bareRuntime.finalize;
  const bareCore = makeCore(bareRuntime);
  await assertBlocked(bareCore.finalize(), 'finalize-unavailable');
});

test('construtor rejeita runtime incompleto em vez de degradar comandos', () => {
  const runtime = makeFakeRuntime();
  delete runtime.cancel;
  assert.throws(
    () => makeCore(runtime),
    (error) => error instanceof SyncCoreBlockedError && error.code === 'runtime-unavailable',
  );
});

function serviceEntry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function makeServiceBackedCore() {
  let hydrated = false;
  let hydrateCalls = 0;
  const cloudProbe = () => ({
    path: 'cached.bin', exists: true, isPlaceholder: true, hydrated,
  });
  const service = new SyncJobService({
    async getSnapshot() {
      return {
        syncRootPath: ROOT,
        indexRevision: 4,
        remoteEntries: [serviceEntry('cached.bin')],
        localEntries: [serviceEntry('cached.bin')],
        baseEntries: [],
        probes: [cloudProbe()],
      };
    },
    async uploadLocal() { return { ok: false, error: 'download-must-not-upload' }; },
    async getPlaceholder() { return cloudProbe(); },
    async materializePlaceholder() { assert.fail('existing placeholder needs no materialization'); },
    async hydratePlaceholder() { hydrateCalls++; hydrated = true; },
  });
  const runtime = {
    syncRootPath: ROOT,
    previewDryRun: (request) => service.previewDryRun(request),
    preview: (request) => service.preview(request),
    start: (planId, planRevision) => service.start(planId, planRevision),
    getStatus: (jobId) => service.getStatus(jobId),
    cancel: (jobId) => service.cancel(jobId),
    currentRemoteVersion: async () => 4,
    close: () => service.shutdown(),
  };
  return { core: makeCore(runtime), hydrateCalls: () => hydrateCalls };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test('sobre o SyncJobService real: sem hydrate o item fica hydrate-explicit-only e o fake nunca é chamado', async () => {
  const { core, hydrateCalls } = makeServiceBackedCore();
  const input = {
    syncRoot: ROOT, direction: 'cloud-to-local',
    scope: { kind: 'selected', paths: ['cached.bin'] },
  };

  const dryRun = await core.previewDryRun(input);
  assert.deepEqual(dryRun.items.map(({ path, status }) => [path, status]), [['cached.bin', 'hydrate-explicit-only']]);
  assert.deepEqual(dryRun.conflicts, []);

  const preview = await core.preview(input);
  assert.equal(preview.eligibleItems, 0);
  const started = await core.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => core.status(started.jobId).state === 'partial'));
  assert.equal(core.status(started.jobId).items[0].state, 'hydrate-explicit-only');
  assert.equal(hydrateCalls(), 0);
});

test('sobre o SyncJobService real: download com hydrate:true explícito hidrata uma vez e conclui', async () => {
  const { core, hydrateCalls } = makeServiceBackedCore();

  const result = await core.download({
    syncRoot: ROOT, scope: { kind: 'selected', paths: ['cached.bin'] }, hydrate: true,
  });

  assert.equal(result.started.status, 'started');
  assert.ok(await waitFor(() => core.status(result.started.jobId).state === 'completed'));
  const job = core.status(result.started.jobId);
  assert.equal(job.items[0].state, 'done');
  assert.equal(hydrateCalls(), 1);
});

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

async function tickUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

test('concorrência: cancel durante start antes do job existir aborta nos gates e nunca chama runtime.start', async () => {
  const startGate = deferred();
  let probeCalls = 0;
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime, {
    probeRootSafety: async () => {
      probeCalls++;
      if (probeCalls > 1) await startGate.promise;
      return 'safe-local';
    },
  });
  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });

  const startPromise = core.start(preview.planId, preview.planRevision);
  assert.ok(await tickUntil(() => probeCalls > 1), 'start deve estar parado no gate de safe-local');
  assert.equal(core.cancelStart(preview.planId), true);
  assert.equal(core.cancelStart('unknown-plan'), false);
  startGate.resolve();
  await assertBlocked(startPromise, 'start-cancelled');
  assert.ok(!callNames(runtime).includes('start'), 'runtime.start não pode ser chamado após cancelStart');
});

test('concorrência: cancelStart durante runtime.start cancela o job assim que ele nasce', async () => {
  const gate = deferred();
  const cancels = [];
  const runtime = makeFakeRuntime();
  runtime.start = async (planId, planRevision) => {
    runtime.calls.push(['start', planId, planRevision]);
    await gate.promise;
    return { status: 'started', jobId: 'job-born' };
  };
  runtime.cancel = (jobId) => {
    cancels.push(jobId);
    return fakeJobSnapshot(jobId, { state: 'cancelling' });
  };
  const core = makeCore(runtime);
  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });

  const startPromise = core.start(preview.planId, preview.planRevision);
  assert.ok(await tickUntil(() => callNames(runtime).includes('start')));
  assert.equal(core.cancelStart(preview.planId), true);
  gate.resolve();
  const started = await startPromise;
  assert.equal(started.status, 'started');
  assert.deepEqual(cancels, ['job-born']);
});

test('concorrência: start duplicado concorrente do mesmo plano tem um único vencedor', async () => {
  const startGate = deferred();
  let probeCalls = 0;
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime, {
    probeRootSafety: async () => {
      probeCalls++;
      if (probeCalls > 1) await startGate.promise;
      return 'safe-local';
    },
  });
  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });

  const first = core.start(preview.planId, preview.planRevision);
  assert.ok(await tickUntil(() => probeCalls > 1), 'primeiro start deve estar parado no gate');
  const second = core.start(preview.planId, preview.planRevision);
  await assertBlocked(second, 'preview-expired-or-unknown');
  startGate.resolve();
  const started = await first;
  assert.equal(started.status, 'started');
  assert.equal(callNames(runtime).filter((name) => name === 'start').length, 1);
});

test('concorrência: preview expirando no meio do start bloqueia antes do dispatch', async () => {
  let nowValue = 1000000;
  let probeCalls = 0;
  const startGate = deferred();
  const runtime = makeFakeRuntime({
    previewResult: (request) => ({
      status: 'ready', planId: 'plan-expiring', planRevision: 3, expiresAt: 1001000,
      direction: request.direction, scope: request.scope, hydrate: false,
      eligibleItems: 1, eligibleBytes: 10,
      plan: makePlan({ direction: request.direction, items: [planItem('a.txt', 'upload-eligible')] }),
    }),
  });
  const core = makeCore(runtime, {
    now: () => nowValue,
    probeRootSafety: async () => {
      probeCalls++;
      if (probeCalls > 1) await startGate.promise;
      return 'safe-local';
    },
  });

  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
  const startPromise = core.start(preview.planId, preview.planRevision);
  assert.ok(await tickUntil(() => probeCalls > 1), 'start deve estar parado no gate ao expirar');
  nowValue = 1005000;
  startGate.resolve();
  await assertBlocked(startPromise, 'preview-expired-or-unknown');
  assert.ok(!callNames(runtime).includes('start'), 'plano expirado no meio do start não pode despachar');
});

for (const state of ['queued', 'running', 'completed', 'partial', 'failed', 'cancelled']) {
  test(`concorrência: status/cancel com job ${state} repassam o estado sem erro nem ressurreição`, () => {
    const afterCancel = state === 'queued' ? 'cancelled' : state === 'running' ? 'cancelling' : state;
    const runtime = makeFakeRuntime({
      statusResult: fakeJobSnapshot('job-x', { state }),
      cancelResult: fakeJobSnapshot('job-x', { state: afterCancel }),
    });
    const core = makeCore(runtime);
    assert.equal(core.status('job-x').state, state);
    assert.equal(core.cancel('job-x').state, afterCancel);
    assert.equal(core.status('job-x').state, state, 'status não pode ser afetado pelo cancelamento alheio');
  });
}

function makeGatedUploadCore() {
  const uploads = [];
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const localSnapshot = {
    syncRootPath: ROOT,
    indexRevision: 4,
    remoteEntries: [],
    localEntries: [serviceEntry('one.txt'), serviceEntry('two.txt')],
    baseEntries: [],
    probes: [
      { path: 'one.txt', exists: true, isPlaceholder: false, hydrated: true },
      { path: 'two.txt', exists: true, isPlaceholder: false, hydrated: true },
    ],
  };
  const service = new SyncJobService({
    async getSnapshot() { return localSnapshot; },
    async uploadLocal(path) {
      uploads.push(path);
      if (path === 'one.txt') await gate;
      return { ok: true };
    },
    async getPlaceholder(path) { return { path, exists: true, isPlaceholder: false, hydrated: true }; },
    async materializePlaceholder() { assert.fail('upload must not materialize'); },
    async hydratePlaceholder() { assert.fail('upload must not hydrate'); },
  });
  const runtime = {
    syncRootPath: ROOT,
    previewDryRun: (request) => service.previewDryRun(request),
    preview: (request) => service.preview(request),
    start: (planId, planRevision) => service.start(planId, planRevision),
    getStatus: (jobId) => service.getStatus(jobId),
    cancel: (jobId) => service.cancel(jobId),
    currentRemoteVersion: async () => 4,
    close: () => service.shutdown(),
  };
  return { core: makeCore(runtime), uploads, releaseFirst: () => releaseFirst() };
}

test('concorrência: cancel com job running no serviço real drena o item atual e cancela o restante', async () => {
  const { core, uploads, releaseFirst } = makeGatedUploadCore();
  const preview = await core.preview({ syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await core.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => core.status(started.jobId).currentPath === 'one.txt'));
  assert.equal(core.status(started.jobId).state, 'running');

  assert.equal(core.cancel(started.jobId).state, 'cancelling');
  releaseFirst();
  assert.ok(await waitFor(() => core.status(started.jobId).state === 'cancelled'));
  const job = core.status(started.jobId);
  assert.deepEqual(uploads, ['one.txt']);
  assert.equal(job.items.find((item) => item.path === 'two.txt').state, 'cancelled');
  // Cancel em estado terminal devolve o snapshot sem ressuscitar o job.
  assert.equal(core.cancel(started.jobId).state, 'cancelled');
  await core.close();
});

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function namedError(name, message) {
  return Object.assign(new Error(message), { name });
}

async function captureAsync(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('esperava rejeição');
}

function captureSync(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail('esperava exceção');
}

function assertSanitizedBlocked(error, code, forbiddenFragments) {
  assert.ok(
    error instanceof SyncCoreBlockedError,
    `esperava SyncCoreBlockedError(${code}), veio ${error && error.constructor && error.constructor.name}: ${error && error.message}`,
  );
  assert.equal(error.code, code);
  for (const fragment of forbiddenFragments) {
    assert.ok(!error.message.includes(fragment), `mensagem vazou trecho proibido: ${fragment}`);
  }
}

const ALL_INPUT = { syncRoot: ROOT, direction: 'local-to-cloud', scope: { kind: 'all' } };

test('erro tipado: previewDryRun com mensagem-token kebab do runtime preserva a razão como código', async () => {
  const runtime = makeFakeRuntime();
  runtime.previewDryRun = async () => {
    throw new Error('remote-refresh-failed');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.previewDryRun(ALL_INPUT));
  assertSanitizedBlocked(error, 'remote-refresh-failed', ['C:\\']);
  assert.equal(error.message, 'remote-refresh-failed');
});

test('erro tipado: previewDryRun com rede sintética recusando preserva o código sem vazar caminho', async () => {
  const runtime = makeFakeRuntime();
  runtime.previewDryRun = async () => {
    throw codedError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:443 at C:\\Users\\test\\TeleVault\\config.json');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.previewDryRun(ALL_INPUT));
  assertSanitizedBlocked(error, 'ECONNREFUSED', ['127.0.0.1', 'config.json', 'connect ECONNREFUSED']);
});

test('erro tipado: previewDryRun com SyncPlanInputError do planner vira invalid-sync-plan com a mensagem autoral', async () => {
  const runtime = makeFakeRuntime();
  runtime.previewDryRun = async () => {
    throw namedError('SyncPlanInputError', 'SyncRoot deve ser um caminho absoluto local, não UNC.');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.previewDryRun(ALL_INPUT));
  assertSanitizedBlocked(error, 'invalid-sync-plan', ['127.0.0.1']);
  assert.equal(error.message, 'SyncRoot deve ser um caminho absoluto local, não UNC.');
});

test('erro tipado: preview com arquivo ausente em TEMP preserva ENOENT sem vazar o caminho', async () => {
  const runtime = makeFakeRuntime();
  runtime.preview = async () => {
    throw codedError('ENOENT', "ENOENT: no such file or directory, open 'C:\\Users\\test\\AppData\\Temp\\televault-x\\base.json'");
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.preview(ALL_INPUT));
  assertSanitizedBlocked(error, 'ENOENT', ['Temp', 'base.json', 'ENOENT: no such file']);
});

test('erro tipado: preview com JSON malformado vira preview-failed sem texto cru da exceção', async () => {
  const runtime = makeFakeRuntime();
  runtime.preview = async () => {
    throw new SyntaxError('Unexpected token } in JSON at position 12 (C:\\Users\\test\\AppData\\Temp\\indice.json)');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.preview(ALL_INPUT));
  assertSanitizedBlocked(error, 'preview-failed', ['Unexpected token', 'indice.json', 'position 12']);
  assert.equal(error.message, 'preview-failed');
});

test('erro tipado: preview com SyncJobBusyError lançado vira sync-root-busy', async () => {
  const runtime = makeFakeRuntime();
  runtime.preview = async () => {
    throw namedError('SyncJobBusyError', 'SyncRoot is busy with another scan or job.');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.preview(ALL_INPUT));
  assertSanitizedBlocked(error, 'sync-root-busy', ['another scan']);
});

test('erro tipado: start com credencial ausente na fixture preserva o código sem vazar segredo', async () => {
  const runtime = makeFakeRuntime();
  runtime.start = async () => {
    throw codedError('headless-credentials-required', 'missing apiHash=SECRET123 for session ABCDEF');
  };
  const core = makeCore(runtime);
  const preview = await core.preview(ALL_INPUT);
  const error = await captureAsync(core.start(preview.planId, preview.planRevision));
  assertSanitizedBlocked(error, 'headless-credentials-required', ['SECRET123', 'apiHash', 'ABCDEF']);
});

test('erro tipado: start com prova remota recusada pela rede preserva ECONNREFUSED e não despacha', async () => {
  const runtime = makeFakeRuntime();
  runtime.currentRemoteVersion = async () => {
    throw codedError('ECONNREFUSED', 'connect ECONNREFUSED at C:\\secret\\session.json');
  };
  const core = makeCore(runtime);
  const preview = await core.preview(ALL_INPUT);
  const error = await captureAsync(core.start(preview.planId, preview.planRevision));
  assertSanitizedBlocked(error, 'ECONNREFUSED', ['session.json', 'C:\\secret']);
  assert.equal(callNames(runtime).filter((name) => name === 'start').length, 0);
});

test('erro tipado: start com erro genérico do runtime vira start-failed sem texto cru', async () => {
  const runtime = makeFakeRuntime();
  runtime.start = async () => {
    throw new Error('socket hang up while PUT C:\\Users\\test\\SyncRoot\\large.bin');
  };
  const core = makeCore(runtime);
  const preview = await core.preview(ALL_INPUT);
  const error = await captureAsync(core.start(preview.planId, preview.planRevision));
  assertSanitizedBlocked(error, 'start-failed', ['socket hang up', 'large.bin']);
});

test('erro tipado: status com erro codificado do runtime preserva o código sem vazar caminho', () => {
  const runtime = makeFakeRuntime();
  runtime.getStatus = () => {
    throw codedError('EACCES', 'EACCES: permission denied, open C:\\Users\\test\\AppData\\index.json');
  };
  const core = makeCore(runtime);
  const error = captureSync(() => core.status('job-1'));
  assertSanitizedBlocked(error, 'EACCES', ['permission denied', 'index.json']);
});

test('erro tipado: cancel com erro genérico do runtime vira cancel-failed sem texto cru', () => {
  const runtime = makeFakeRuntime();
  runtime.cancel = () => {
    throw new Error('cancel blew up at C:\\Users\\test\\session.json');
  };
  const core = makeCore(runtime);
  const error = captureSync(() => core.cancel('job-1'));
  assertSanitizedBlocked(error, 'cancel-failed', ['blew up', 'session.json']);
});

test('erro tipado: finalize com conflito codificado preserva o código sem vazar caminho', async () => {
  const runtime = makeFakeRuntime();
  runtime.finalize = async () => {
    throw codedError('EINDEXVERSIONCONFLICT', 'index version conflict for C:\\Users\\test\\indice.json');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.finalize());
  assertSanitizedBlocked(error, 'EINDEXVERSIONCONFLICT', ['indice.json', 'version conflict for']);
});

test('erro tipado: close com erro genérico vira close-failed sem texto cru', async () => {
  const runtime = makeFakeRuntime();
  runtime.close = async () => {
    throw new Error('close failed for handle C:\\Users\\test\\SyncRoot');
  };
  const core = makeCore(runtime);
  const error = await captureAsync(core.close());
  assertSanitizedBlocked(error, 'close-failed', ['close failed for', 'SyncRoot']);
});

test('erro tipado: probe safe-local que lança com caminho continua genérico sem vazar', async () => {
  const runtime = makeFakeRuntime();
  const core = makeCore(runtime, {
    probeRootSafety: async () => {
      throw new Error('probe exploded at C:\\SyncRoot\\secret-profile');
    },
  });
  const error = await captureAsync(core.previewDryRun(ALL_INPUT));
  assertSanitizedBlocked(error, 'sync-root-not-safe-local', ['secret-profile', 'probe exploded']);
  assert.equal(error.message, 'sync-root-not-safe-local');
  assert.deepEqual(callNames(runtime), []);
});

test('preview sem credenciais no core: runtime fake + root sintético classificam sem nenhuma credencial', async () => {
  const runtime = makeFakeRuntime({
    dryRunItems: [{ path: 'a.txt', status: 'upload-eligible', reason: 'synthetic' }],
  });
  const core = makeCore(runtime);
  const result = await core.previewDryRun(ALL_INPUT);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(callNames(runtime), ['previewDryRun']);
});

test('preview standalone sem credenciais: gate de snapshots do entrypoint rejeita fonte ausente sem vazar caminho', () => {
  const { requireValidatedIndexSnapshots } = require('../scripts/televault-cli');
  assert.throws(
    () => requireValidatedIndexSnapshots(null),
    (error) => /sem prova safe-local/.test(error.message) && !error.message.includes('C:\\'),
  );
});

test('preview standalone sem credenciais: factory real falha fechado tipado sem mutar dataDir/root sintéticos em TEMP', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createHeadlessUploadRuntime, HeadlessSyncBlockedError } = require('../src/cfapi/sync-headless-runtime');
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-nocreds-'));
  const rootDir = path.join(baseDir, 'root');
  const dataDir = path.join(baseDir, 'data');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  const snapshotOf = (dir) => fs.readdirSync(dir).sort()
    .map((name) => `${name}:${fs.statSync(path.join(dir, name)).size}`).join('|');
  const rootBefore = snapshotOf(rootDir);
  try {
    await assert.rejects(
      () => createHeadlessUploadRuntime({
        canonicalSyncRoot: rootDir,
        dataDir,
        indexPath: path.join(dataDir, 'indice.json'),
        apiId: 0,
        apiHash: '',
        session: '',
        channel: undefined,
        masterKey: null,
        partSizeMib: 1,
        allowUploads: false,
      }),
      (error) => error instanceof HeadlessSyncBlockedError
        && /^(headless-profile-|sync-root-not-safe-local)/.test(error.code),
    );
  } finally {
    assert.equal(snapshotOf(rootDir), rootBefore, 'root sintético não pode mudar');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'dataDir sintético deve seguir com 0 arquivos');
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
