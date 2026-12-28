'use strict';

// Fase A: flag TELEVAULT_MERGE_V2 (default off) no IndexSyncCoordinator.
// Flag off  -> caminho legado mesclarIndices (sync.ts), contrato preservado.
// Flag on   -> mergeIndex discriminado (ready|blocked) de index-store/merge.ts:
//              ready aplica document; blocked (node OU meta conflicts) aborta
//              fail-closed sem aplicar nem descartar nada, registrando
//              mergeBlocked + folderErrors 'merge-conflict-blocked'.
// Contrato HEAD: applyRemote retorna boolean; sucesso limpa mergeBlocked e os
// folderErrors 'merge-conflict-blocked'/'remote-index-locked'.
// TEMP+fakes only; zero rede/perfil/Telegram.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexSyncCoordinator } = require('../src/engine/index-sync-coordinator');
const { IndexStore } = require('../src/index-store');

function node(pathValue, overrides = {}) {
  return { path: pathValue, type: 'file', size: 10, mtime: 1000, parts: [{ msgId: 1, size: 10 }], ...overrides };
}

function doc(nodes, rev = 1, meta = {}) {
  return { app: 'televault', version: 1, rev, nodes, meta };
}

async function setup(t, { base, local, flag }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-coord-'));
  t.after(() => {
    delete process.env.TELEVAULT_MERGE_V2;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  if (flag === undefined) delete process.env.TELEVAULT_MERGE_V2;
  else process.env.TELEVAULT_MERGE_V2 = flag;

  const index = new IndexStore(path.join(dir, 'index.json'));
  index.fromJSON(doc(local.nodes, local.rev, local.meta));

  const cfg = { lastBackupMsgId: 41 };
  const saved = [];
  const logs = [];
  const audits = [];
  const fakePastas = {
    list: () => [{ chave: 'doc', path: '/doc.txt', title: 'doc', off: false, apagado: false, arquivos: 1, bytes: 10 }],
    topLevelFolder: () => null,
    entryFor: () => null,
    folderMap: () => ({}),
    processPending: async () => {},
    detectChannels: async () => {},
    importChannels: async () => 0,
    verifyDeleted: async () => {},
    reactivate: () => null,
    pending: new Set(),
  };
  const coordinator = new IndexSyncCoordinator({
    dataDir: dir,
    index,
    pastas: fakePastas,
    getConfig: () => cfg,
    saveConfig: (c) => saved.push(JSON.parse(JSON.stringify(c))),
    getTg: () => null,
    getServer: () => null,
    getMasterKey: () => null,
    setRemoteLockedIndex: () => {},
    isStopping: () => false,
    serial: (fn) => fn(),
    log: (...args) => logs.push(args.join(' ')),
    emit: () => {},
    audit: (type, detail, meta) => audits.push({ type, detail, meta }),
  });
  if (base) {
    coordinator.writeBase(doc(base.nodes, base.rev, base.meta));
    await coordinator.flushBase();
  }
  return { dir, index, cfg, saved, logs, audits, coordinator };
}

function pathsOf(index) {
  return index.toJSON().nodes.map((n) => n.path).filter((p) => p !== '/').sort();
}

const BASE_FILE = 'indice-base.json';

test('Fase A flag OFF (default): HEAD v2-only aplica via mergeIndex discriminado', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt'), node('/local-only.txt')], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt'), node('/remote-only.txt')], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: undefined });

  const applied = coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) });

  assert.equal(applied, true);
  assert.deepEqual(pathsOf(index), ['/a.txt', '/local-only.txt', '/remote-only.txt']);
  assert.equal(cfg.lastBackupMsgId, 42);
  assert.equal(coordinator.mergeBlocked, null);
});

test('Fase A flag ON sem conflito: aplica document do mergeIndex discriminado', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: { sync: { chats: {} } } };
  const local = {
    nodes: [node('/a.txt'), node('/local-only.txt')],
    rev: 2,
    meta: { sync: { chats: { c1: { on: true } } } },
  };
  const remote = {
    nodes: [node('/a.txt'), node('/remote-only.txt')],
    rev: 3,
    meta: { sync: { chats: {} } },
  };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  // Pre-sujando o estado de bloqueio: o sucesso deve limpar tudo (contrato HEAD).
  coordinator.mergeBlocked = { paths: ['/doc.txt'], at: 1 };
  coordinator.folderErrors.record('doc', 'merge-conflict-blocked');
  coordinator.folderErrors.record('doc', 'remote-index-locked');

  const applied = coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) });

  assert.equal(applied, true);
  assert.deepEqual(pathsOf(index), ['/a.txt', '/local-only.txt', '/remote-only.txt']);
  assert.equal(cfg.lastBackupMsgId, 42);
  assert.equal(coordinator.mergeBlocked, null);
  assert.equal(coordinator.folderErrors.snapshot(), null);
  // Meta vem do merge-meta do merge.ts (convergente com sync.ts), nao de mesclarIndices.
  assert.deepEqual(Object.keys(index.liveMeta().sync.chats), ['c1']);
});

test('Fase A flag ON com conflito de node: aborta fail-closed byte-identico', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20, mtime: 2000 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { dir, index, cfg, saved, logs, audits, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  const localJsonBefore = JSON.stringify(index.toJSON());

  const applied = coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) });

  assert.equal(applied, false);
  // Nada aplicado: indice local identico ao snapshot pre-merge (exceto savedAt,
  // carimbo volatil do toJSON, nao conteudo).
  const stripVolatile = (j) => JSON.stringify({ ...j, savedAt: 0 });
  const afterJson = JSON.stringify(index.toJSON());
  assert.equal(stripVolatile(JSON.parse(afterJson)), stripVolatile(JSON.parse(localJsonBefore)));
  assert.equal(index.toJSON().nodes.find((n) => n.path === '/doc.txt').size, 20);
  // Nada descartado: base e config intocados.
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(saved.length, 0);
  // Trava de publicacao + telemetria do contrato HEAD.
  assert.deepEqual(coordinator.mergeBlocked.paths, ['/doc.txt']);
  const snap = coordinator.folderErrors.snapshot();
  assert.ok(snap && snap.doc && snap.doc.code === 'merge-conflict-blocked', JSON.stringify(snap));
  assert.ok(logs.some((l) => l.includes('publicação travada')));
  assert.equal(audits.at(-1).type, 'INDEX_MERGE_V2_BLOCKED');
  assert.equal(audits.at(-1).meta.conflicts[0].path, '/doc.txt');
  const info = coordinator.syncInfo();
  assert.deepEqual(info.mergeBlocked.paths, ['/doc.txt']);
  assert.equal(info.errosPorPasta.doc.code, 'merge-conflict-blocked');
});

test('Fase A flag ON com conflito de meta apenas: aborta e nao sobrescreve meta', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: { marker: 'base' } };
  const local = { nodes: [node('/a.txt')], rev: 2, meta: { marker: 'local' } };
  const remote = { nodes: [node('/a.txt')], rev: 3, meta: { marker: 'remote' } };
  const { dir, index, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');

  const applied = coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) });

  assert.equal(applied, false);
  // Meta divergente NAO foi sobrescrita (nem por mergeMeta legado nem pelo remoto).
  assert.equal(index.liveMeta().marker, 'local');
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.ok(coordinator.mergeBlocked.paths.length >= 1);
  assert.ok(coordinator.mergeBlocked.paths.some((p) => p.includes('marker')));
});

test('merge remoto transacional persiste índice antes de base e checkpoint', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt'), node('/local-only.txt')], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt'), node('/remote-only.txt')], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const order = [];
  const saveNow = index.saveNow.bind(index);
  index.saveNow = async () => { order.push('index'); await saveNow(); };
  const writeBase = coordinator.writeBaseConfirmed.bind(coordinator);
  coordinator.writeBaseConfirmed = async (json) => { order.push('base'); await writeBase(json); };
  const saveConfig = coordinator.deps.saveConfig;
  coordinator.deps.saveConfig = (next) => { order.push('config'); saveConfig(next); };

  assert.equal(await coordinator.applyRemoteTransactional({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), true);
  assert.deepEqual(order, ['index', 'base', 'config']);
  assert.equal(cfg.lastBackupMsgId, 42);
  assert.deepEqual(pathsOf(index), ['/a.txt', '/local-only.txt', '/remote-only.txt']);
  assert.deepEqual(JSON.parse(fs.readFileSync(index.filePath(), 'utf8')).nodes.map((entry) => entry.path).filter((value) => value !== '/').sort(), ['/a.txt', '/local-only.txt', '/remote-only.txt']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8')).nodes.map((entry) => entry.path).sort(), ['/a.txt', '/remote-only.txt']);
});

test('falha ao persistir base no merge automático restaura índice e checkpoint', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt'), node('/local-only.txt')], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt'), node('/remote-only.txt')], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  coordinator.writeBaseConfirmed = async () => { throw new Error('base-write-failed'); };

  await assert.rejects(
    coordinator.applyRemoteTransactional({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
    /base-write-failed/,
  );
  assert.deepEqual(pathsOf(index), ['/a.txt', '/local-only.txt']);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
});

test('falha ao persistir índice remoto não avança base nem checkpoint e restaura memória', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt'), node('/local-only.txt')], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt'), node('/remote-only.txt')], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  index.saveNow = async () => { throw new Error('disk-full'); };

  await assert.rejects(
    coordinator.applyRemoteTransactional({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
    /disk-full/,
  );
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.deepEqual(pathsOf(index), ['/a.txt', '/local-only.txt']);
  assert.equal(index.get('/a.txt').size, 10);
  assert.equal(index.get('/local-only.txt').size, 10);
});

test('fetchChanges retorna false quando encontrou índice remoto mas o merge foi bloqueado', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20, mtime: 2000 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  const applied = await coordinator.fetchChanges();

  assert.equal(applied, false);
  assert.equal(cfg.lastBackupMsgId, 41, 'índice remoto bloqueado não deve avançar o checkpoint');
  assert.equal(index.toJSON().nodes.find((entry) => entry.path === '/doc.txt').size, 20);
  assert.deepEqual(coordinator.mergeBlocked.paths, ['/doc.txt']);
});



test('revisão de conflito captura identidade opaca e detecta alteração posterior do índice local', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });

  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);

  const review = coordinator.mergeReviewStatus();
  assert.equal(Object.hasOwn(review, 'remoteMsgId'), false);
  assert.match(review.id, /^mr1:[a-f0-9]{64}$/);
  assert.equal(review.stale, false);
  assert.equal(coordinator.syncInfo().mergeReview.id, review.id);
  assert.equal(typeof review.capturedAt, 'number');
  assert.equal(JSON.stringify(review).includes('fingerprint'), false);
  assert.equal(JSON.stringify(review).includes('msgId'), false);
  assert.equal(JSON.stringify(coordinator.syncInfo().mergeReview).includes('remoteMsgId'), false);

  index.get('/doc.txt').size = 21;
  assert.equal(coordinator.mergeReviewStatus().stale, true);
});

test('revisão de conflito fica obsoleta quando a base muda', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { coordinator } = await setup(t, { base, local, flag: '1' });

  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  assert.equal(coordinator.mergeReviewStatus().stale, false);

  coordinator.writeBase(doc([node('/doc.txt', { size: 11 })], 4, {}));
  assert.equal(coordinator.mergeReviewStatus().stale, true);
});

test('nova aplicação remota limpa a revisão de conflito anterior', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20 })], rev: 2, meta: {} };
  const remoteConflict = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { coordinator } = await setup(t, { base, local, flag: '1' });

  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remoteConflict.nodes, remoteConflict.rev, remoteConflict.meta) }), false);
  assert.ok(coordinator.mergeReviewStatus());

  const remoteReady = { nodes: [node('/doc.txt', { size: 20 })], rev: 4, meta: {} };
  assert.equal(coordinator.applyRemote({ msgId: 43, data: doc(remoteReady.nodes, remoteReady.rev, remoteReady.meta) }), true);
  assert.equal(coordinator.mergeReviewStatus(), null);
});


test('validação remota da revisão busca o índice mais recente dentro da seção serial', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { coordinator, cfg } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  const calls = [];
  coordinator.deps.serial = async (fn) => { calls.push('enter'); const result = await fn(); calls.push('exit'); return result; };
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async (after, key) => {
      calls.push(`fetch:${after}:${key === null}`);
      return { msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) };
    },
  });

  assert.deepEqual(await coordinator.validateLatestMergeReview(review.id), { valid: true, reason: null });
  assert.deepEqual(calls, ['enter', 'fetch:41:true', 'exit']);
  assert.equal(cfg.lastBackupMsgId, 41, 'validar não avança checkpoint');
});

test('delete-modify com identidade preservada aceita a versao remota quando o local deletou', async (t) => {
  const base = { nodes: [node('/a.txt', { fileId: 'stable-1', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { fileId: 'stable-1', size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({ peer: { id: 1 }, findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }) });
  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'accept-remote'), { status: 'resolved', remaining: [] });
  assert.equal(index.get('/a.txt').fileId, 'stable-1');
  assert.equal(index.get('/a.txt').size, 30);
  assert.equal(cfg.lastBackupMsgId, 42);
});

test('delete-modify com identidade preservada mantem a versao local quando o remoto deletou', async (t) => {
  const base = { nodes: [node('/a.txt', { fileId: 'stable-1', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { fileId: 'stable-1', size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({ peer: { id: 1 }, findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }) });
  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local'), { status: 'resolved', remaining: [] });
  assert.equal(index.get('/a.txt').fileId, 'stable-1');
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 42);
});

test('repetir resolucao ja confirmada nao duplica mutacao nem checkpoint', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { index, cfg, saved, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({ peer: { id: 1 }, findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }) });
  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local'), { status: 'resolved', remaining: [] });
  const savedAfterCommit = saved.length;
  const repeated = await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local');
  assert.deepEqual(repeated, { status: 'stale', reason: 'review-missing' });
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 42);
  assert.equal(saved.length, savedAfterCommit);
});

test('delete-modify sem fileId estavel permanece bloqueado sem mutacao', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({ peer: { id: 1 }, findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }) });
  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'accept-remote'), { status: 'unsupported', reason: 'unsupported-conflict' });
  assert.equal(index.get('/a.txt'), null);
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('resolução individual acumula escolhas, recalcula merge e só persiste quando não restam conflitos', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 }), node('/b.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 }), node('/b.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 }), node('/b.txt', { size: 30 })], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  const first = await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local');
  assert.deepEqual(first, { status: 'pending', remaining: ['/b.txt'] });
  assert.deepEqual(pathsOf(index), ['/a.txt', '/b.txt']);
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);

  const second = await coordinator.resolveLatestMergeConflict(review.id, '/b.txt', 'accept-remote');
  assert.deepEqual(second, { status: 'resolved', remaining: [] });
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(index.get('/b.txt').size, 30);
  assert.equal(cfg.lastBackupMsgId, 42);
  assert.equal(coordinator.mergeReviewStatus(), null);
  assert.equal(coordinator.mergeBlocked, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8')).nodes.map((entry) => entry.path).sort(), ['/a.txt', '/b.txt']);
});

test('delete-modify permite manter a deleção local ou restaurar a versão remota', async (t) => {
  const base = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), []);
  assert.equal(cfg.lastBackupMsgId, 42);
});

test('delete-modify permite manter a versão local quando a nuvem removeu o arquivo', async (t) => {
  const base = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 20, mtime: 2000 })], rev: 2, meta: {} };
  const remote = { nodes: [], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/doc.txt']);
  assert.equal(index.get('/doc.txt').size, 20);
  assert.equal(index.get('/doc.txt').fileId, 'stable-file');
  assert.equal(cfg.lastBackupMsgId, 42);
});

test('delete-modify restaura a versão remota quando a deleção local é rejeitada', async (t) => {
  const base = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'accept-remote'), {
    status: 'resolved',
    remaining: [],
  });
  assert.equal(index.get('/doc.txt').size, 30);
  assert.equal(index.get('/doc.txt').fileId, 'stable-file');
});

test('delete-modify aceita deleção remota quando a versão local é rejeitada', async (t) => {
  const base = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { fileId: 'stable-file', size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'accept-remote'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), []);
});

test('delete-modify permanece bloqueado quando fileId não comprova a identidade', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'accept-remote'), {
    status: 'unsupported',
    reason: 'unsupported-conflict',
  });
  assert.deepEqual(pathsOf(index), []);
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('delete-modify permanece bloqueado quando fileId diverge da identidade da base', async (t) => {
  const base = { nodes: [node('/doc.txt', { fileId: 'base-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { fileId: 'different-file', size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/doc.txt', 'accept-remote'), {
    status: 'unsupported',
    reason: 'unsupported-conflict',
  });
  assert.deepEqual(pathsOf(index), []);
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('rename-collision ao manter local aplica origem e destino como um único grupo', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file' })], rev: 1, meta: {} };
  const local = { nodes: [node('/new.txt', { fileId: 'moving-file' })], rev: 2, meta: {} };
  const remote = {
    nodes: [
      node('/old.txt', { fileId: 'moving-file' }),
      node('/new.txt', { fileId: 'remote-occupant', size: 20 }),
    ],
    rev: 3,
    meta: {},
  };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/new.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/new.txt']);
  assert.equal(index.get('/new.txt').fileId, 'moving-file');
});

test('rename-collision ao aceitar remoto preserva o arquivo original e o ocupante remoto', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file' })], rev: 1, meta: {} };
  const local = { nodes: [node('/new.txt', { fileId: 'moving-file' })], rev: 2, meta: {} };
  const remote = {
    nodes: [
      node('/old.txt', { fileId: 'moving-file' }),
      node('/new.txt', { fileId: 'remote-occupant', size: 20 }),
    ],
    rev: 3,
    meta: {},
  };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/new.txt', 'accept-remote'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/new.txt', '/old.txt']);
  assert.equal(index.get('/old.txt').fileId, 'moving-file');
  assert.equal(index.get('/new.txt').fileId, 'remote-occupant');
});

test('rename-collision mantém grupo remoto quando a nuvem move e o local ocupa o destino', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file' })], rev: 1, meta: {} };
  const local = {
    nodes: [
      node('/old.txt', { fileId: 'moving-file' }),
      node('/new.txt', { fileId: 'local-occupant', size: 20 }),
    ],
    rev: 2,
    meta: {},
  };
  const remote = { nodes: [node('/new.txt', { fileId: 'moving-file' })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/new.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/new.txt', '/old.txt']);
  assert.equal(index.get('/old.txt').fileId, 'moving-file');
  assert.equal(index.get('/new.txt').fileId, 'local-occupant');
});

test('move-modify ao manter local escolhe movimento e conteúdo da mesma versão', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/new.txt', { fileId: 'moving-file', size: 10 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/old.txt', { fileId: 'moving-file', size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/old.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/new.txt']);
  assert.equal(index.get('/new.txt').fileId, 'moving-file');
  assert.equal(index.get('/new.txt').size, 10);
});

test('move-modify ao aceitar remoto escolhe edição e localização da mesma versão', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file', size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/new.txt', { fileId: 'moving-file', size: 10 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/old.txt', { fileId: 'moving-file', size: 30, mtime: 3000 })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/old.txt', 'accept-remote'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/old.txt']);
  assert.equal(index.get('/old.txt').fileId, 'moving-file');
  assert.equal(index.get('/old.txt').size, 30);
});

test('move-move mantém o destino local como grupo atômico', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file' })], rev: 1, meta: {} };
  const local = { nodes: [node('/left.txt', { fileId: 'moving-file' })], rev: 2, meta: {} };
  const remote = { nodes: [node('/right.txt', { fileId: 'moving-file' })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/left.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/left.txt']);
  assert.equal(index.get('/left.txt').fileId, 'moving-file');
});

test('move-move mantém o destino remoto como grupo atômico', async (t) => {
  const base = { nodes: [node('/old.txt', { fileId: 'moving-file' })], rev: 1, meta: {} };
  const local = { nodes: [node('/left.txt', { fileId: 'moving-file' })], rev: 2, meta: {} };
  const remote = { nodes: [node('/right.txt', { fileId: 'moving-file' })], rev: 3, meta: {} };
  const { index, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/left.txt', 'accept-remote'), {
    status: 'resolved',
    remaining: [],
  });
  assert.deepEqual(pathsOf(index), ['/right.txt']);
  assert.equal(index.get('/right.txt').fileId, 'moving-file');
});

test('falha de persistência durante resolução mantém revisão e escolhas recuperáveis', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });
  const saveNow = index.saveNow.bind(index);
  index.saveNow = async () => { throw new Error('disk-full'); };

  await assert.rejects(
    coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local'),
    /disk-full/,
  );
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.equal(coordinator.mergeReviewStatus().id, review.id);

  index.saveNow = saveNow;
  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local'), {
    status: 'resolved',
    remaining: [],
  });
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 42);
});

test('falha ao gravar base após índice persistido restaura o índice sem avançar checkpoint', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });
  coordinator.writeBaseConfirmed = async () => { throw new Error('base-write-failed'); };

  await assert.rejects(
    coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'accept-remote'),
    /base-write-failed/,
  );
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.equal(coordinator.mergeReviewStatus().stale, false);
});

test('falha ao salvar checkpoint reverte índice e base e mantém a revisão', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { dir, index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  const baseBefore = fs.readFileSync(path.join(dir, BASE_FILE), 'utf8');
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });
  const saveConfig = coordinator.deps.saveConfig;
  let saveAttempts = 0;
  coordinator.deps.saveConfig = (next) => {
    saveAttempts++;
    if (saveAttempts === 1) throw new Error('config-write-failed');
    saveConfig(next);
  };

  await assert.rejects(
    coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'accept-remote'),
    /config-write-failed/,
  );
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 41);
  assert.equal(fs.readFileSync(path.join(dir, BASE_FILE), 'utf8'), baseBefore);
  assert.equal(coordinator.mergeReviewStatus().id, review.id);
  assert.equal(saveAttempts, 2);
});

test('resolução individual rejeita revisão remota obsoleta sem mutar índice ou checkpoint', async (t) => {
  const base = { nodes: [node('/a.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/a.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/a.txt', { size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 43, data: doc(remote.nodes, 4, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/a.txt', 'keep-local'), {
    status: 'stale',
    reason: 'remote-changed',
  });
  assert.equal(index.get('/a.txt').size, 20);
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('resolução individual recusa conflito de metadados e tipos estruturais sem alterar estado', async (t) => {
  const base = { nodes: [node('/a.txt')], rev: 1, meta: { marker: 'base' } };
  const local = { nodes: [node('/a.txt')], rev: 2, meta: { marker: 'local' } };
  const remote = { nodes: [node('/a.txt')], rev: 3, meta: { marker: 'remote' } };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/meta/marker', 'keep-local'), {
    status: 'unsupported',
    reason: 'unsupported-conflict',
  });
  assert.equal(index.liveMeta().marker, 'local');
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('resolução individual não escolhe automaticamente entre diretório e arquivo', async (t) => {
  const base = { nodes: [], rev: 1, meta: {} };
  const local = { nodes: [{ path: '/collision', type: 'dir', mtime: 10, ctime: 10 }], rev: 2, meta: {} };
  const remote = { nodes: [node('/collision', { size: 30 })], rev: 3, meta: {} };
  const { index, cfg, coordinator } = await setup(t, { base, local, flag: '1' });
  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();
  coordinator.deps.getTg = () => ({
    peer: { id: 1 },
    findLatestIndex: async () => ({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }),
  });

  assert.deepEqual(await coordinator.resolveLatestMergeConflict(review.id, '/collision', 'keep-local'), {
    status: 'unsupported',
    reason: 'unsupported-conflict',
  });
  assert.equal(index.get('/collision').type, 'dir');
  assert.equal(cfg.lastBackupMsgId, 41);
});

test('validação da revisão exige identidade, base, índice local e mensagem remota idênticos', async (t) => {
  const base = { nodes: [node('/doc.txt', { size: 10 })], rev: 1, meta: {} };
  const local = { nodes: [node('/doc.txt', { size: 20 })], rev: 2, meta: {} };
  const remote = { nodes: [node('/doc.txt', { size: 30 })], rev: 3, meta: {} };
  const { coordinator } = await setup(t, { base, local, flag: '1' });

  assert.equal(coordinator.applyRemote({ msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), false);
  const review = coordinator.mergeReviewStatus();

  assert.deepEqual(coordinator.validateMergeReview(review.id, { msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), {
    valid: true,
    reason: null,
  });
  assert.deepEqual(coordinator.validateMergeReview(review.id, { msgId: 43, data: doc(remote.nodes, remote.rev, remote.meta) }), {
    valid: false,
    reason: 'remote-changed',
  });
  assert.deepEqual(coordinator.validateMergeReview(review.id, { msgId: 42, data: doc([node('/doc.txt', { size: 31 })], 3, {}) }), {
    valid: false,
    reason: 'remote-changed',
  });
  assert.deepEqual(coordinator.validateMergeReview('mr1:wrong', { msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), {
    valid: false,
    reason: 'review-mismatch',
  });
  assert.deepEqual(coordinator.validateMergeReview(review.id, null), {
    valid: false,
    reason: 'remote-changed',
  });

  coordinator.writeBase(doc([node('/doc.txt', { size: 11 })], 4, {}));
  assert.deepEqual(coordinator.validateMergeReview(review.id, { msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), {
    valid: false,
    reason: 'base-changed',
  });
  coordinator.writeBase(doc(base.nodes, base.rev, base.meta));

  coordinator.deps.index.get('/doc.txt').size = 21;
  assert.deepEqual(coordinator.validateMergeReview(review.id, { msgId: 42, data: doc(remote.nodes, remote.rev, remote.meta) }), {
    valid: false,
    reason: 'local-changed',
  });
});
