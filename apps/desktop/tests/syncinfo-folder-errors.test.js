'use strict';
// Pure-logic tests for the syncInfo per-folder error contract
// (docs/syncinfo-folder-error-contract.md). No disk, network or real profile.

const test = require('node:test');
const assert = require('node:assert/strict');
const { FolderErrorRegistry, codeForKnownError } = require('../src/engine/sync-folder-errors');
const { IndexSyncCoordinator } = require('../src/engine/index-sync-coordinator');
const { SyncJobService, SyncPausedError } = require('../src/cfapi/sync-jobs');

test('registry registra bloqueado com catálogo, conta ocorrências e carimba o relógio injetado', () => {
  let now = 1000;
  const registry = new FolderErrorRegistry(() => now);
  assert.equal(registry.snapshot(), null);
  registry.record('/docs', 'merge-conflict-blocked');
  now = 2000;
  registry.record('/docs', 'merge-conflict-blocked');
  assert.deepEqual(registry.snapshot(), {
    '/docs': {
      code: 'merge-conflict-blocked',
      kind: 'conflict',
      retryable: false,
      message: 'Conflito de merge pendente; sincronização travada até resolver.',
      at: 2000,
      count: 2,
    },
  });
  registry.record('/docs', 'job-failed');
  assert.equal(registry.snapshot()['/docs'].code, 'job-failed');
  assert.equal(registry.snapshot()['/docs'].kind, 'error');
  assert.equal(registry.snapshot()['/docs'].retryable, true);
  assert.equal(registry.snapshot()['/docs'].count, 1);
  registry.clear('/docs');
  assert.equal(registry.snapshot(), null);
});

test('pausado nasce do SyncPausedError real pelo mapeamento allowlist', () => {
  assert.equal(codeForKnownError(new SyncPausedError()), 'sync-paused');
  const registry = new FolderErrorRegistry(() => 5000);
  registry.recordFailure('/fotos', new SyncPausedError());
  assert.deepEqual(registry.snapshot(), {
    '/fotos': { code: 'sync-paused', kind: 'error', retryable: false, message: 'Sincronização pausada.', at: 5000, count: 1 },
  });
});

test('sanitização: caminho absoluto, segredo e exceção crua nunca entram no campo', () => {
  const registry = new FolderErrorRegistry(() => 7000);
  const malicious = Object.assign(
    new Error('C:\\Users\\segredo\\token.txt TOKEN-123 vazou'),
    { code: 'io-failed' },
  );
  registry.recordFailure('/docs', malicious, 'unknown');
  registry.recordFailure('/fotos', new Error('C:\\segredo\\outro.txt'), 'job-failed');
  registry.recordToken('/arquivos', '../../etc/passwd', 'job-failed');
  registry.recordToken('/midia', 'verify-verify-mismatch', 'job-failed');
  const serialized = JSON.stringify(registry.snapshot());
  assert.equal(serialized.includes('segredo'), false);
  assert.equal(serialized.includes('TOKEN-123'), false);
  assert.equal(serialized.includes('C:'), false);
  assert.equal(serialized.includes('passwd'), false);
  assert.equal(serialized.includes('vazou'), false);
  assert.equal(registry.snapshot()['/docs'].code, 'io-failed');
  assert.equal(registry.snapshot()['/fotos'].code, 'job-failed');
  assert.equal(registry.snapshot()['/arquivos'].code, 'job-failed');
  assert.equal(registry.snapshot()['/midia'].code, 'verify-mismatch');
});

test('código desconhecido cai no fallback tipado, nunca no texto da exceção', () => {
  assert.equal(codeForKnownError(new Error('qualquer coisa')), null);
  assert.equal(codeForKnownError({ code: 'weird-secret-code' }), null);
  assert.equal(codeForKnownError(null), null);
  assert.equal(codeForKnownError({ code: 'headless-remote-index-locked' }), 'remote-index-locked');
  assert.equal(codeForKnownError({ code: 'verify-mismatch' }), 'verify-mismatch');
});

function fileNode(path, size) {
  return { path, type: 'file', size, mtime: 100, fileId: `id-${size}`, parts: [{ msgId: size, size }] };
}

function makeCoordinator({ base, local, folders }) {
  const index = {
    meta: {},
    liveMeta() { return this.meta; },
    rev: local.rev,
    toJSON: () => structuredClone(local),
    fromJSON: () => {},
    flushSave: async () => {},
    saveNow: () => {},
    changed: () => {},
    stats: () => ({ files: 0, dirs: 0, bytes: 0 }),
  };
  const deps = {
    dataDir: 'unused',
    index,
    pastas: { list: () => folders },
    getConfig: () => ({}),
    saveConfig: () => {},
    getTg: () => null,
    getServer: () => null,
    getMasterKey: () => null,
    setRemoteLockedIndex: () => {},
    isStopping: () => false,
    serial: async (fn) => fn(),
    log: () => {},
    emit: () => {},
    audit: () => {},
  };
  const coordinator = new IndexSyncCoordinator(deps);
  coordinator.readBase = () => structuredClone(base);
  coordinator.writeBase = () => {};
  return { coordinator, deps };
}

const FOLDERS = [{ chave: '/docs', path: '/docs', title: 'Docs', off: false, apagado: false, arquivos: 1, bytes: 10 }];

test('syncInfo expõe erro bloqueado da pasta fora do FilesView e limpa no merge pronto', () => {
  const base = { rev: 1, nodes: [fileNode('/docs/a.txt', 10)], meta: {} };
  const local = { rev: 1, nodes: [fileNode('/docs/a.txt', 20)], meta: {} };
  const remote = { rev: 1, nodes: [fileNode('/docs/a.txt', 30)], meta: {} };
  const { coordinator } = makeCoordinator({ base, local, folders: FOLDERS });
  assert.equal(coordinator.syncInfo().errosPorPasta, null);
  assert.equal(coordinator.applyRemote({ msgId: 9, data: structuredClone(remote) }), false);
  const entry = coordinator.syncInfo().errosPorPasta['/docs'];
  assert.equal(entry.code, 'merge-conflict-blocked');
  assert.equal(entry.message, 'Conflito de merge pendente; sincronização travada até resolver.');
  assert.equal(entry.count, 1);
  assert.equal(JSON.stringify(coordinator.syncInfo().errosPorPasta).includes('C:\\'), false);
  assert.equal(coordinator.applyRemote({ msgId: 10, data: structuredClone(local) }), true);
  assert.equal(coordinator.syncInfo().errosPorPasta, null);
});

test('syncInfo expõe remote-index-locked por pasta quando o índice remoto está bloqueado', async () => {
  const base = { rev: 1, nodes: [], meta: {} };
  const local = { rev: 1, nodes: [], meta: {} };
  const { coordinator, deps } = makeCoordinator({ base, local, folders: FOLDERS });
  deps.getTg = () => ({ peer: {}, findLatestIndex: async () => ({ msgId: 9, locked: true, data: null }) });
  assert.equal(await coordinator.fetchChanges(), false);
  assert.equal(coordinator.syncInfo().errosPorPasta['/docs'].code, 'remote-index-locked');
});

test('syncInfo expõe resumo sanitizado dos conflitos de índice sem IDs de partes ou chaves', () => {
  const base = { rev: 1, nodes: [fileNode('/docs/a.txt', 10)], meta: {} };
  const local = { rev: 2, nodes: [fileNode('/docs/a.txt', 20)], meta: {} };
  const remote = { rev: 3, nodes: [fileNode('/docs/a.txt', 30)], meta: {} };
  const { coordinator } = makeCoordinator({ base, local, folders: FOLDERS });

  assert.equal(coordinator.applyRemote({ msgId: 9, data: structuredClone(remote) }), false);

  const details = coordinator.syncInfo().mergeConflicts;
  assert.equal(details.length, 1);
  assert.deepEqual(details[0], {
    path: '/docs/a.txt',
    kind: 'file',
    type: 'modify-modify',
    local: { present: true, path: '/docs/a.txt', nodeType: 'file', size: 20, mtime: 100 },
    remote: { present: true, path: '/docs/a.txt', nodeType: 'file', size: 30, mtime: 100 },
  });
  const serialized = JSON.stringify(details);
  assert.equal(serialized.includes('fileId'), false);
  assert.equal(serialized.includes('msgId'), false);
  assert.equal(serialized.includes('wrappedKey'), false);
});

test('syncInfo expõe conflitos de meta sem vazar valores do vault', () => {
  const vault = (salt) => ({ v: 1, salt, keyCheck: { ct: 'secret-ciphertext' } });
  const base = { rev: 1, nodes: [], meta: { vault: vault('base') } };
  const local = { rev: 2, nodes: [], meta: { vault: vault('local') } };
  const remote = { rev: 3, nodes: [], meta: { vault: vault('remote') } };
  const { coordinator } = makeCoordinator({ base, local, folders: FOLDERS });

  assert.equal(coordinator.applyRemote({ msgId: 9, data: structuredClone(remote) }), false);

  const details = coordinator.syncInfo().mergeConflicts;
  assert.deepEqual(details, [{
    path: '/meta/vault',
    kind: 'meta',
    type: 'modify-modify',
    local: { present: true },
    remote: { present: true },
  }]);
  assert.equal(JSON.stringify(details).includes('secret-ciphertext'), false);
});

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}
function probe(path, overrides = {}) {
  return { path, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}
function snapshot(overrides = {}) {
  return { syncRootPath: 'C:\\SyncRoot', indexRevision: 4, remoteEntries: [], localEntries: [], baseEntries: [], probes: [], ...overrides };
}
async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test('job recusado por pausa notifica o outcome sync-paused da pasta', async () => {
  const outcomes = [];
  const service = new SyncJobService({
    isSyncPaused: () => true,
    onFolderItemOutcome: (path, token) => outcomes.push({ path, token }),
    async getSnapshot() { return snapshot({ localEntries: [entry('docs/a.txt')], probes: [probe('docs/a.txt')] }); },
    async uploadLocal() { return { ok: true }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  await assert.rejects(
    service.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/docs/a.txt'] } }),
    (error) => error instanceof SyncPausedError,
  );
  assert.deepEqual(outcomes, [{ path: '/docs/a.txt', token: 'sync-paused' }]);
});

test('item de job falho notifica o outcome tipado da pasta', async () => {
  const outcomes = [];
  const snap = snapshot({ localEntries: [entry('docs/a.txt')], probes: [probe('docs/a.txt')] });
  const service = new SyncJobService({
    onFolderItemOutcome: (path, token) => outcomes.push({ path, token }),
    async getSnapshot() { return snap; },
    async uploadLocal() { return { ok: false, error: 'io-failed' }; },
    async getPlaceholder(path) { return probe(path); },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
    newId: (() => { let id = 0; return () => `job-${++id}`; })(),
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/docs/a.txt'] } });
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  assert.ok(await waitFor(() => service.getStatus(started.jobId).state === 'failed'));
  assert.deepEqual(outcomes, [{ path: 'docs/a.txt', token: 'io-failed' }]);
});
