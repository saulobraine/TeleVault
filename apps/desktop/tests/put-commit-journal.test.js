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
let flipOnCleanup = false;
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
    if (request === './orphans') return activeMocks.orphans;
  }
  return originalLoad.apply(this, arguments);
};

const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint.js');
const { OrphanDeleteJournal } = require(orphanJournalPath);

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

const OLD_PARTS = [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true }];

function buildCommitEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-commit-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  const deletedMsgIds = [];
  const realStore = new UploadCheckpointStore(checkpointDir);
  activeMocks = {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() { if (flipOnCleanup) journalFull = false; },
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _reqPath, state) {
        state.uploadedParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 }, dono: true }];
        state.ref = { type: 'channel', id: 7 };
        state.totalPlain = 7;
        state.totalEnc = 7;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts() { return []; },
      createCheckpointStore: () => realStore,
    },
    orphans: {
      async deleteOrphanParts(_storage, _index, _log, parts) {
        deletedMsgIds.push(...parts.map((part) => part.msgId));
        return [];
      },
    },
  };
  delete require.cache[putPath];
  const handlePut = require(putPath).handlePut;
  const ctx = {
    index: { get: () => null, putFile: (reqPath) => (reqPath === '/doc.bin' ? OLD_PARTS : []) },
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
  // ITEM 2 (Watchtower A2): as partes da versão anterior vão para o journal de
  // PENDÊNCIA de publicação — a varredura de boot não o lê e a deleção só
  // acontece em DriveServer.confirmIndexPublication().
  const pendingJournal = new OrphanDeleteJournal(checkpointDir, null, { fileName: 'orphan-deletes-pending.json' });
  return { ctx, handlePut, logs, deletedMsgIds, journal: new OrphanDeleteJournal(checkpointDir), pendingJournal };
}

test('commit com journal ENOSPC enfileira as oldParts em memória e o próximo PUT as jornaliza na pendência de publicação', async (t) => {
  const env = buildCommitEnv(t);
  journalFull = true;
  const firstResponse = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), firstResponse, '/doc.bin');
  assert.equal(firstResponse.status, 201, 'commit não pode falhar por causa do journal das partes antigas');
  assert.deepEqual(env.deletedMsgIds, [], 'sem journal gravado, as oldParts não são apagadas');
  journalFull = false;
  const secondResponse = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), secondResponse, '/other.bin');
  assert.equal(secondResponse.status, 201);
  assert.deepEqual(env.deletedMsgIds, [], 'partes antigas só saem do Telegram depois da publicação do índice');
  assert.deepEqual((await env.pendingJournal.load()).map((part) => part.msgId), [1], 'disco de volta: o próximo ciclo reaproveita a fila pendente e jornaliza as oldParts');
  assert.deepEqual(await env.journal.load(), [], 'o journal comum (varredura de boot) não recebe parte pendente de publicação');
});

test('retry após cleanupPutParts jornaliza e apaga as oldParts no mesmo PUT quando o cleanup libera o disco', async (t) => {
  const env = buildCommitEnv(t);
  journalFull = true;
  flipOnCleanup = true;
  try {
    const response = makeResponse();
    await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
    assert.equal(response.status, 201);
  } finally {
    flipOnCleanup = false;
    journalFull = false;
  }
  assert.deepEqual((await env.pendingJournal.load()).map((part) => part.msgId), [1], 'temporários liberados no finally abrem espaço para jornalizar a pendência ainda neste PUT');
  assert.deepEqual(env.deletedMsgIds, [], 'a deleção espera a publicação do índice');
});

test('commit com journal saudável journaliza as oldParts na pendência e nada fica enfileirado para o próximo PUT', async (t) => {
  const env = buildCommitEnv(t);
  const firstResponse = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), firstResponse, '/doc.bin');
  assert.equal(firstResponse.status, 201);
  assert.deepEqual(env.deletedMsgIds, [], 'partes antigas não são apagadas no commit');
  assert.deepEqual((await env.pendingJournal.load()).map((part) => part.msgId), [1], 'pendência de publicação registrada');
  const secondResponse = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), secondResponse, '/other.bin');
  assert.equal(secondResponse.status, 201);
  assert.deepEqual(await env.pendingJournal.load(), [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true }], 'sem pendência nova, o flush posterior não duplica nem apaga');
  assert.deepEqual(await env.journal.load(), []);
});
