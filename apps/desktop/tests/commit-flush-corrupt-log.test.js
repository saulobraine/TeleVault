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

test('flush da fila pós-commit com journal corrompido nomeia a corrupção no log sem mudar o comportamento de dados', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-flush-corrupt-'));
  t.after(() => { journalFull = false; fs.rmSync(dir, { recursive: true, force: true }); });
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  // ITEM 2: o flush pós-commit escreve no journal de PENDÊNCIA de publicação.
  const journalFile = path.join(checkpointDir, 'orphan-deletes-pending.json');
  const logs = [];
  const deletedMsgIds = [];
  const realStore = new UploadCheckpointStore(checkpointDir);
  activeMocks = {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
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

  journalFull = true;
  const firstResponse = makeResponse();
  await handlePut(ctx, makeRequest(), firstResponse, '/doc.bin');
  assert.equal(firstResponse.status, 201);
  assert.deepEqual(deletedMsgIds, [], 'journal cheio no commit: oldParts enfileiradas, nada apagado');

  fs.writeFileSync(journalFile, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x7b, 0x22, 0x80]));
  journalFull = false;
  logs.length = 0;
  const secondResponse = makeResponse();
  await handlePut(ctx, makeRequest(), secondResponse, '/other.bin');
  assert.equal(secondResponse.status, 201);
  assert.ok(
    logs.some((line) => line.includes('Não consegui ler o journal de órfãos (arquivo corrompido)')),
    'o flush precisa nomear a corrupção no log em vez de tratá-la como journal vazio silencioso',
  );
  assert.deepEqual(deletedMsgIds, [], 'comportamento de dados inalterado: nada é apagado antes da publicação do índice');
  const pendingAfterFlush = await new OrphanDeleteJournal(checkpointDir, null, { fileName: 'orphan-deletes-pending.json' }).load();
  assert.deepEqual(pendingAfterFlush.map((part) => part.msgId), [1], 'journal de pendência final legível com as oldParts enfileiradas para depois da publicação');
});
