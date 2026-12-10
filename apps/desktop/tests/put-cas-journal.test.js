'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { indexNodeVersionToken } = require('../src/index-store/version');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint.js');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal.js');
const { deleteOrphanParts } = require('../src/webdav/orphans.js');

function loadHandlePut(t, mocks) {
  const putPath = require.resolve('../src/webdav/put.js');
  const originalLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function (request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return mocks.uploadCheckpoint || { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts };
    if (parent?.filename === putPath && request === './orphans') return mocks.orphans || { deleteOrphanParts: async () => [] };
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

function makeRequest(headers) {
  const req = new EventEmitter();
  req.headers = headers;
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

const OLD_NODE = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
const CHANGED_NODE = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'remote-new-file', parts: [{ msgId: 2, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
const NEW_PART = { msgId: 99, size: 7, chat: { type: 'channel', id: 7 }, dono: true };

function buildCasRaceEnv(t, { removeImpl } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const realStore = new UploadCheckpointStore(checkpointDir);
  const remote = new Set([99]);
  const logs = [];
  let currentNode = OLD_NODE;
  let rollbackCalls = 0;
  let committed = 0;
  const handlePut = loadHandlePut(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: OLD_NODE }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _reqPath, state) {
        state.uploadedParts = [NEW_PART];
        state.ref = { type: 'channel', id: 7 };
        state.totalPlain = 7;
        state.totalEnc = 7;
        currentNode = CHANGED_NODE;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(_ctx, parts) {
        rollbackCalls++;
        for (const part of parts) remote.delete(part.msgId);
        return [];
      },
      createCheckpointStore: () => ({
        load: (reqPath) => realStore.load(reqPath),
        remove: removeImpl || ((reqPath) => realStore.remove(reqPath)),
      }),
    },
  });
  const ctx = {
    index: {
      get: (reqPath) => (reqPath === '/doc.bin' ? currentNode : { path: '/', type: 'dir' }),
      putFile: () => { committed++; return OLD_NODE.parts; },
    },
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
  return {
    dir, ctx, handlePut, realStore, remote, logs,
    journal: new OrphanDeleteJournal(checkpointDir),
    rollbackCalls: () => rollbackCalls,
    committedCount: () => committed,
  };
}

async function seedCasCheckpoint(env) {
  await env.realStore.save({
    v: 1, reqPath: '/doc.bin', totalPlain: 7, partSizeMib: 1, contentSha256: 'b'.repeat(64),
    fileId: 'cas-file', wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    ref: { type: 'channel', id: 7 },
    parts: [{ partIndex: 0, msgId: 99, plainSize: 7, encSize: 7, chat: { type: 'channel', id: 7 } }],
  });
}

test('conflito CAS com remoção do checkpoint falhando retém as partes no journal para reap e checkpoint consistente', async (t) => {
  const env = buildCasRaceEnv(t, {
    removeImpl: async () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
  });
  await seedCasCheckpoint(env);
  const res = makeResponse();
  await env.handlePut(env.ctx, makeRequest({ 'x-televault-expected-index-version': indexNodeVersionToken(OLD_NODE) }), res, '/doc.bin');
  assert.equal(res.status, 412, 'falha de limpeza nunca suprime o 412');
  assert.equal(env.rollbackCalls(), 0, '/molde journal-before-delete: sem checkpoint removido, o rollback não apaga — o journal retém para a varredura');
  assert.deepEqual((await env.journal.load()).map((part) => part.msgId), [99], 'parte do conflito segue jornalizada para reap');
  assert.equal(env.remote.has(99), true);
  assert.deepEqual((await env.realStore.load('/doc.bin'))?.parts.map((part) => part.msgId), [99], 'checkpoint consistente com o journal');
  assert.equal(env.committedCount(), 0);
});

test('disco de volta: a varredura reaproveita o journal retido do CAS e limpa as partes', async (t) => {
  const env = buildCasRaceEnv(t, {
    removeImpl: async () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
  });
  await seedCasCheckpoint(env);
  const res = makeResponse();
  await env.handlePut(env.ctx, makeRequest({ 'x-televault-expected-index-version': indexNodeVersionToken(OLD_NODE) }), res, '/doc.bin');
  assert.equal(res.status, 412);
  // Disco de volta: replay equivalente à varredura de boot (server.ts sweepOrphanDeletes): load -> delete -> discard.
  const storage = {
    async deleteMessages(ids) { for (const id of ids) env.remote.delete(id); },
  };
  const index = { usedTags: () => new Set() };
  const journaledParts = await env.journal.load();
  const failedParts = await deleteOrphanParts(storage, index, env.ctx.log, journaledParts);
  assert.deepEqual(failedParts, []);
  await env.journal.discard(journaledParts);
  await env.realStore.remove('/doc.bin');
  assert.equal(env.remote.has(99), false, 'varredura apaga a parte retida pelo CAS');
  assert.deepEqual(await env.journal.load(), []);
  assert.equal(await env.realStore.load('/doc.bin'), null, 'checkpoint consistente é removido na limpeza seguinte');
});

test('caminho feliz do CAS: remoção ok apaga as partes na hora e esvazia o journal', async (t) => {
  const env = buildCasRaceEnv(t);
  await seedCasCheckpoint(env);
  const res = makeResponse();
  await env.handlePut(env.ctx, makeRequest({ 'x-televault-expected-index-version': indexNodeVersionToken(OLD_NODE) }), res, '/doc.bin');
  assert.equal(res.status, 412);
  assert.equal(env.rollbackCalls(), 1, 'com journal e remoção ok, o rollback prossegue como antes');
  assert.equal(env.remote.has(99), false);
  assert.deepEqual(await env.journal.load(), [], 'partes apagadas saem do journal');
  assert.equal(await env.realStore.load('/doc.bin'), null, 'checkpoint removido no caminho feliz');
  assert.equal(env.committedCount(), 0);
});
