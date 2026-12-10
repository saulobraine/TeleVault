'use strict';
// P1-1/P1-2 integration proof with faithful fakes (TEMP only, no network):
//  - Faithful PUT fake enforces the DriveServer rule (webdav/put.ts:146):
//    expected must equal indexNodeVersionToken(index.get(path)) or absent.
//    The existing fakes ignored `expected`; this one does not.
//  - Token flow: preview snapshot localIndexVersion -> SyncJobService ->
//    uploadLocal(expectedIndexVersion) -> PUT header -> server compare.
//    Remote divergence after our PUT is caught at finalize (planPublication
//    vs freshest remote); local-index divergence at PUT is caught by CAS.
//  - Scenarios: (S1) localIndex == remote/base; (S2) localIndex stale at
//    dispatch (concurrent commit between revalidation and PUT hook);
//    (S3) retry after 1st upload with recomputed token.
//  - P1-2: finalize journals instead of deleting inline; sweep deletes only
//    against a fresh remote reference and retains still-referenced parts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

// Test lives at apps/desktop/tests/, so the desktop dir is one level up.
// TELEVAULT_DESKTOP_DIR override keeps working for staged copies elsewhere.
const DESKTOP_DIR = process.env.TELEVAULT_DESKTOP_DIR
  ? path.resolve(process.env.TELEVAULT_DESKTOP_DIR)
  : path.resolve(__dirname, '..');
const runtimeMod = require(path.join(DESKTOP_DIR, 'src', 'cfapi', 'sync-headless-runtime.js'));
const { createHeadlessRuntimeCore, journalHeadlessOrphans, sweepHeadlessOrphans } = runtimeMod;
const { IndexStore } = require(path.join(DESKTOP_DIR, 'src', 'index-store.js'));
const { indexNodeVersionToken } = require(path.join(DESKTOP_DIR, 'src', 'index-store', 'version.js'));
const { OrphanDeleteJournal } = require(path.join(DESKTOP_DIR, 'src', 'webdav', 'orphan-journal.js'));

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';

function emptyStream() { return new Readable({ read() { this.push(null); } }); }

function node(p, overrides = {}) {
  return {
    path: p, type: 'file', size: 10, mtime: 100, fileId: `fid-${p}`,
    parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }],
    ...overrides,
  };
}

function fakeTelegram(initial) {
  let current = initial;
  const calls = { find: [], backup: [], deletes: [] };
  return {
    calls,
    setRemote(json, msgId) { current = { msgId, json }; },
    async findLatestIndex(knownMsgId) {
      calls.find.push(knownMsgId);
      if (!current) return null;
      if (knownMsgId && knownMsgId === current.msgId) return { msgId: current.msgId, same: true };
      return { msgId: current.msgId, data: current.json };
    },
    async backupIndex(json, _tmp, _key, oldMsgId) {
      calls.backup.push({ rev: json.rev, oldMsgId: oldMsgId ?? null });
      calls.backupJson = json;
      current = { msgId: 999, json };
      return 999;
    },
    async deleteMessages(ids, _ref) { calls.deletes.push(...ids); },
    async disconnect() {},
  };
}

/** Faithful DriveServer PUT: mismatch -> EINDEXVERSIONCONFLICT, no commit. */
function faithfulPut(index) {
  const seen = [];
  const put = async (abs, expected, opened) => {
    const rel = '/' + path.relative(ROOT, abs).split(path.sep).join('/');
    seen.push({ rel, expected });
    const currentToken = indexNodeVersionToken(index.get(rel));
    if (expected !== currentToken) {
      const err = new Error(`faithful-412: expected ${expected} current ${currentToken}`);
      err.code = 'EINDEXVERSIONCONFLICT';
      throw err;
    }
    opened.stream.destroy();
    index.putFile(rel, { size: 20, parts: [{ msgId: 777, size: 20, chat: { type: 'channel', id: 1 } }], mtime: 200 });
  };
  put.seen = seen;
  return put;
}

function diskEntry(rel, size, mtimeMs) {
  return { path: rel, abs: path.join(ROOT, rel), size, mtimeMs };
}

function makeRuntime({ telegram, index, dir, baseJson, localJson, put, openRegularFile }) {
  return createHeadlessRuntimeCore({
    syncRoot: ROOT, tempDir: dir, masterKey: Buffer.alloc(32, 7), index,
    baseJson, localJson, telegram,
    lstat: async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 }),
    scanLocal: async () => [diskEntry('a.txt', 20, 200)],
    openRegularFile: openRegularFile || (async () => ({ stream: emptyStream(), size: 0, verifyUnchanged: async () => true })),
    put, disposeResources: async () => {}, allowUploads: true, rootIdentity: { dev: 1, ino: 2 }, log: () => {},
  });
}

async function waitJob(runtime, jobId) {
  let job;
  for (let i = 0; i < 200; i++) {
    job = runtime.getStatus(jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return job;
}

function freshIndex(dir, nodes) {
  const index = new IndexStore(path.join(dir, 'i.json'));
  index.fromJSON({ nodes, meta: {} });
  return index;
}

test('P1-1 S1: localIndex igual ao remoto — token da preview flui ao PUT fiel e commita', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-s1-'));
  const remoteNode = node('/a.txt', { size: 10, mtime: 100 });
  const index = freshIndex(dir, [remoteNode]); // localIndex == remote
  const put = faithfulPut(index);
  const rt = makeRuntime({
    dir, index, put,
    telegram: fakeTelegram({ msgId: 20, json: { rev: 1, nodes: [remoteNode], meta: {} } }),
    baseJson: { nodes: [node('/a.txt', { size: 10, mtime: 100 })], meta: {} },
    localJson: { nodes: [remoteNode], meta: {} },
  });
  const preview = await rt.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/a.txt'] } });
  assert.equal(preview.eligibleItems, 1);
  const started = await rt.start(preview.planId, preview.planRevision);
  const job = await waitJob(rt, started.jobId);
  assert.equal(job.state, 'completed', JSON.stringify(job.items));
  assert.equal(put.seen.length, 1);
  assert.equal(put.seen[0].expected, indexNodeVersionToken(remoteNode),
    'expected enviado ao PUT deve ser o token do nó da preview (localIndex==remoto)');
  assert.equal((await rt.finalize()).status, 'published');
  await rt.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1-1 S2: commit concorrente entre revalidação e PUT — CAS 412 tipado, sem sobrescrever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-s2-'));
  const remoteNode = node('/a.txt', { size: 10, mtime: 100 });
  // putFile não preserva fileId (nó novo sem ele): o token esperado é o do nó
  // pós-putFile, não o do literal — capturado após o commit concorrente.
  let concurrentToken = null;
  const index = freshIndex(dir, [remoteNode]);
  const put = faithfulPut(index);
  let raced = false;
  const rt = makeRuntime({
    dir, index, put,
    telegram: fakeTelegram({ msgId: 21, json: { rev: 1, nodes: [remoteNode], meta: {} } }),
    baseJson: { nodes: [node('/a.txt', { size: 10, mtime: 100 })], meta: {} },
    localJson: { nodes: [remoteNode], meta: {} },
    // Hook pós-revalidação/pré-PUT (openRegularFile roda depois do
    // _revalidatePlannedItem): simula o escritor local concorrente.
    openRegularFile: async () => {
      if (!raced) {
        raced = true;
        index.putFile('/a.txt', { size: 66, parts: [{ msgId: 66, size: 66, chat: { type: 'channel', id: 1 } }], mtime: 666 });
        concurrentToken = indexNodeVersionToken(index.get('/a.txt'));
      }
      return { stream: emptyStream(), size: 0, verifyUnchanged: async () => true };
    },
  });
  const preview = await rt.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/a.txt'] } });
  const started = await rt.start(preview.planId, preview.planRevision);
  const job = await waitJob(rt, started.jobId);
  const item = job.items.find((c) => c.path === 'a.txt');
  assert.equal(item.state, 'conflict', JSON.stringify(job.items));
  assert.equal(item.reason, 'remote-version-conflict-at-put-commit');
  assert.equal(put.seen[0].expected, indexNodeVersionToken(remoteNode), 'PUT saiu com o token da preview');
  assert.equal(indexNodeVersionToken(index.get('/a.txt')), concurrentToken,
    'CAS preservou o nó concorrente (nosso PUT não sobrescreveu)');
  assert.equal((await rt.finalize()).status, 'no-uploads');
  await rt.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1-1 S3: retry pós-1º upload — token recalculado do índice corrente commita sem 412 espúrio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-s3-'));
  const index = freshIndex(dir, []);
  const put = faithfulPut(index);
  // Create (sem localIndexEntry): absent -> null casa com índice vazio.
  await put(path.join(ROOT, 'a.txt'), null, { stream: emptyStream(), size: 0, verifyUnchanged: async () => true });
  const tokenAfterFirst = indexNodeVersionToken(index.get('/a.txt'));
  assert.ok(tokenAfterFirst, 'primeiro PUT commita no índice');
  // Retry (re-plan/revalidação recalcula localIndexVersion do índice atual).
  await put(path.join(ROOT, 'a.txt'), tokenAfterFirst, { stream: emptyStream(), size: 0, verifyUnchanged: async () => true });
  assert.equal(put.seen.length, 2);
  assert.equal(put.seen[1].expected, tokenAfterFirst);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1-2: finalize journaliza sem deletar inline; sweep respeita referência fresca', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-p12-'));
  const replacedPart = { msgId: 111, size: 10, chat: { type: 'channel', id: 1 }, dono: true };
  const remoteNode = node('/a.txt', { size: 10, mtime: 100, parts: [replacedPart] });
  const index = freshIndex(dir, [remoteNode]);
  const tg = fakeTelegram({ msgId: 30, json: { rev: 1, nodes: [remoteNode], meta: {} } });
  const rt = makeRuntime({
    dir, index, put: faithfulPut(index), telegram: tg,
    baseJson: { nodes: [node('/a.txt', { size: 10, mtime: 100, parts: [replacedPart] })], meta: {} },
    localJson: { nodes: [remoteNode], meta: {} },
  });
  const preview = await rt.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/a.txt'] } });
  assert.equal(preview.eligibleItems, 1);
  const started = await rt.start(preview.planId, preview.planRevision);
  assert.equal((await waitJob(rt, started.jobId)).state, 'completed');
  assert.equal((await rt.finalize()).status, 'published');
  assert.deepEqual(tg.calls.deletes, [], 'finalize não pode deletar inline (anti-TOCTOU)');
  const journal = new OrphanDeleteJournal(path.join(dir, 'checkpoints'));
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [111], 'substituída vai ao journal');
  // Outro escritor re-referencia 111 no índice remoto mais novo:
  tg.setRemote({ rev: 9, nodes: [node('/a.txt', { size: 10, mtime: 100, parts: [replacedPart] })], meta: {} }, 31);
  await rt.sweepOrphanDeletes();
  assert.deepEqual(tg.calls.deletes, [], 'sweep NÃO deleta parte viva na referência fresca');
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [111], 'journal retém a ainda-referenciada');
  // Referência some: sweep deleta e limpa o journal.
  tg.setRemote({ rev: 10, nodes: [], meta: {} }, 32);
  await rt.sweepOrphanDeletes();
  assert.deepEqual(tg.calls.deletes, [111]);
  assert.deepEqual(await journal.load(), []);
  await rt.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1-2 helper: journal nunca deleta; sweep deleta só órfã e retém a viva no journal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-helper-'));
  try {
    const deleted = [];
    const telegram = { async deleteMessages(ids) { deleted.push(...ids); } };
    await journalHeadlessOrphans(dir, [
      { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
      { msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true },
    ], () => {});
    assert.deepEqual(deleted, [], 'journal nunca deleta');
    const fresh = {
      app: 'TeleVault', version: 1, rev: 3,
      nodes: [
        { path: '/', type: 'dir' },
        { path: '/doc.bin', type: 'file', size: 9, mtime: 1, fileId: 'new', parts: [{ msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true }], wrappedKey: {} },
      ],
      meta: {},
    };
    await sweepHeadlessOrphans(telegram, dir, fresh, () => {});
    assert.deepEqual(deleted, [1]);
    assert.deepEqual(await new OrphanDeleteJournal(path.join(dir, 'checkpoints')).load(), [
      { msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
