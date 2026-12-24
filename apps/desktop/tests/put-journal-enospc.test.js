'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

function enospc() {
  return Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
}

let journalFull = false;
let activeMocks = null;
const realWriteFile = fs.promises.writeFile;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...fs.promises,
    writeFile: async (targetPath, ...rest) => {
      if (journalFull && String(targetPath).includes('orphan-deletes')) throw enospc();
      return realWriteFile(targetPath, ...rest);
    },
  },
};
const orphanJournalPath = require.resolve('../src/webdav/orphan-journal.js');
const putPath = require.resolve('../src/webdav/put.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && parent.filename === orphanJournalPath && request === 'node:fs') return fakeJournalFs;
  if (activeMocks && parent && parent.filename === putPath) {
    if (request === './put-receive') return activeMocks.putReceive;
    if (request === './put-upload') return activeMocks.putUpload;
    if (request === './upload-checkpoint') return activeMocks.uploadCheckpoint || { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts };
    if (request === './orphans') return activeMocks.orphans || { deleteOrphanParts: async () => [] };
  }
  return originalLoad.apply(this, arguments);
};

const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint.js');
const { OrphanDeleteJournal } = require(orphanJournalPath);
const { UploadPool } = require('../src/webdav/upload-pool.js');
const { uploadEncryptedParts } = require('../src/webdav/put-upload.js');
const { deleteOrphanParts } = require('../src/webdav/orphans.js');

function makeRequest() {
  const req = new EventEmitter();
  req.headers = { 'content-length': '7' };
  req.destroyed = false;
  req.aborted = false;
  req.complete = true;
  req.pause = () => {};
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; };
  return req;
}

function makeResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function makeTracker() {
  return { id: 'transfer-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} };
}

function loadHandlePut(mocks) {
  activeMocks = mocks;
  delete require.cache[putPath];
  return require(putPath).handlePut;
}

async function runJournalFullCancel(t, rollbackResult) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-enospc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  let rollbackCalls = 0;
  const realStore = new UploadCheckpointStore(checkpointDir);
  const handlePut = loadHandlePut({
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, reqPath, state) {
        state.uploadedParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 }, dono: true }];
        state.ref = { type: 'channel', id: 7 };
        await realStore.save({
          v: 1, reqPath, totalPlain: 7, partSizeMib: 1, contentSha256: 'b'.repeat(64),
          fileId: state.fileId, wrappedKey: state.wrappedKey, ref: state.ref,
          parts: [{ partIndex: 0, msgId: 99, plainSize: 7, encSize: 7, chat: state.ref }],
        });
        throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      },
      async rollbackUploadedParts(_ctx, parts) { rollbackCalls++; return rollbackResult(parts); },
      createCheckpointStore: () => realStore,
    },
  });
  const ctx = {
    index: { get: () => null, putFile: () => [] },
    storage: {},
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir,
    log: (...args) => logs.push(args.join(' ')),
    onActivity() {},
    onTransferComplete() {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    uploads: { acquire: async () => ({}), acquireSendSlot: async () => ({}), release() {} },
    _track: () => makeTracker(),
    registerTransferControl() {},
    _tmpInUse: new Set(),
  };
  journalFull = true;
  try {
    await assert.rejects(handlePut(ctx, makeRequest(), makeResponse(), '/doc.bin'), /cancelado/);
  } finally {
    journalFull = false;
  }
  return {
    logs,
    rollbackCalls: () => rollbackCalls,
    checkpoint: await realStore.load('/doc.bin'),
    journalEntries: await new OrphanDeleteJournal(checkpointDir).load(),
  };
}

test('cancel durante o upload com journal ENOSPC e rollback falhando retém o checkpoint em vez de apagar partes sem registro', async (t) => {
  const result = await runJournalFullCancel(t, (parts) => parts);
  assert.equal(result.rollbackCalls(), 0, 'parte sem journal nunca deve ser apagada: a falha de delete a deixaria órfã sem registro');
  assert.deepEqual(result.checkpoint?.parts.map((part) => part.msgId), [99], 'checkpoint retido é o registro que permite limpar na próxima tentativa');
  assert.deepEqual(result.journalEntries, []);
  // Decisao do usuario (auditoria 2026-12): cancelamento preserva o progresso
  // (checkpoint + partes ja enviadas) e portanto nem tenta jornalizar/apagar.
  assert.ok(result.logs.some((line) => line.includes('cancelamento-preserva-progresso')));
});

test('cancel durante o upload com journal ENOSPC nunca apaga partes sem registro mesmo com rollback saudável', async (t) => {
  const result = await runJournalFullCancel(t, () => []);
  assert.equal(result.rollbackCalls(), 0, 'journal-before-delete: sem registro gravado, o delete não pode prosseguir');
  assert.deepEqual(result.checkpoint?.parts.map((part) => part.msgId), [99]);
});

function makeStaleUploadEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-stale-enospc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tmpDir = path.join(dir, 'tmp');
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(checkpointDir, { recursive: true });
  const remote = new Set([77]);
  const logs = [];
  let deleteAttempts = 0;
  let deleteHandler = async (ids) => { for (const id of ids) remote.delete(id); };
  const ctx = {
    storage: {
      async uploadFile() { return { msgId: 500, size: 16 }; },
      async deleteMessages(ids) { deleteAttempts++; return deleteHandler(ids); },
    },
    index: { get: () => null, usedTags: () => new Set() },
    tmpDir, checkpointDir, hooks: {},
    uploads: new UploadPool(2, () => {}),
    log: (...args) => logs.push(args.join(' ')),
    onActivity() {},
    getMasterKey: () => Buffer.alloc(32, 7),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    _tmpInUse: new Set(),
    _track: () => makeTracker(),
    _untrack() {},
    registerTransferControl() {},
  };
  const store = new UploadCheckpointStore(checkpointDir);
  const journal = new OrphanDeleteJournal(checkpointDir);
  function makeState(tag) {
    const filePath = path.join(tmpDir, `part-${tag}.bin`);
    fs.writeFileSync(filePath, Buffer.alloc(16, 1));
    return {
      fileId: `file-${tag}`, fileKey: Buffer.alloc(32, 3), wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
      startEpoch: 1, partSizeMib: 1, contentSha256: 'c'.repeat(64), tmpId: tag,
      partsMeta: [{ filePath, stream: null, enc: null, partIndex: 0, plainSize: 16, encSize: 16 }],
      uploadedParts: [], ref: null, totalPlain: 16, totalEnc: 16, cur: null, nextPartIndex: 1, ends: [],
      recvAt: { id: 'recv', manualPaused: false },
    };
  }
  async function seedStaleCheckpoint() {
    await store.save({
      v: 1, publicationVersion: 1, reqPath: '/doc.bin', totalPlain: 999, partSizeMib: 1, contentSha256: 'a'.repeat(64),
      fileId: 'stale-file', wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
      ref: { type: 'channel', id: 7 },
      parts: [{ partIndex: 0, msgId: 77, plainSize: 100, encSize: 112 }],
    });
  }
  return {
    dir, ctx, remote, logs, store, journal, makeState, seedStaleCheckpoint,
    deleteAttempts: () => deleteAttempts,
    failDeletes: () => { deleteHandler = async () => { throw enospc(); }; },
    healDeletes: () => { deleteHandler = async (ids) => { for (const id of ids) remote.delete(id); }; },
  };
}

test('checkpoint stale com delete falhando fica jornalizado para o reap posterior', async (t) => {
  const env = makeStaleUploadEnv(t);
  await env.seedStaleCheckpoint();
  env.failDeletes();
  await uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('s1'), () => false);
  assert.deepEqual((await env.journal.load()).map((part) => part.msgId), [77], 'delete falhou depois do journal: a parte continua registrada para reap');
  assert.equal(env.remote.has(77), true);
  env.healDeletes();
  // Replay equivalente à varredura de boot (server.ts sweepOrphanDeletes): load -> delete -> discard.
  const journaledParts = await env.journal.load();
  const failedParts = await deleteOrphanParts(env.ctx.storage, env.ctx.index, env.ctx.log, journaledParts);
  assert.deepEqual(failedParts, []);
  await env.journal.discard(journaledParts);
  assert.equal(env.remote.has(77), false, 'reap posterior apaga a parte retida');
  assert.deepEqual(await env.journal.load(), []);
});

test('journal ENOSPC no checkpoint stale retém o checkpoint e a próxima tentativa limpa depois que o disco volta', async (t) => {
  const env = makeStaleUploadEnv(t);
  await env.seedStaleCheckpoint();
  journalFull = true;
  try {
    await assert.rejects(uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('s2'), () => false), (err) => err && err.code === 'ENOSPC');
  } finally {
    journalFull = false;
  }
  assert.equal(env.deleteAttempts(), 0, 'sem journal gravado, o stale não pode ser apagado');
  assert.deepEqual((await env.store.load('/doc.bin'))?.parts.map((part) => part.msgId), [77], 'checkpoint stale retido mantém o registro das partes');
  await assert.doesNotReject(uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('s3'), () => false));
  assert.equal(env.remote.has(77), false, 'disco de volta: a próxima tentativa jornaliza, apaga e descarta');
  assert.deepEqual(await env.journal.load(), []);
});
