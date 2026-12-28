'use strict';

// Crash-window hunt round 2 (Marlowe): the in-memory queuedOrphanParts retry
// queue. Pre-commit journaling is now mandatory: ENOSPC before the commit must
// abort the replacement. A post-commit retry can still fail transiently after
// the durable pre-journal succeeded; that entry must remain queued and drain
// without deleting parts when preserveReplacedParts is enabled.
//
// TEMP + fakes; journal ENOSPC injected via fs hook.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

let journalFailAtTempWrite = 0;
let journalTempWriteCount = 0;
let activeMocks = null;
const realWriteFile = fs.promises.writeFile;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...fs.promises,
    writeFile: async (targetPath, ...rest) => {
      if (String(targetPath).includes('orphan-deletes') && String(targetPath).endsWith('.tmp')) {
        journalTempWriteCount += 1;
        if (journalTempWriteCount === journalFailAtTempWrite) {
          throw Object.assign(new Error('ENOSPC simulated'), { code: 'ENOSPC' });
        }
      }
      return realWriteFile(targetPath, ...rest);
    },
  },
};
const journalPath = require.resolve('../src/webdav/orphan-journal.js');
const putPath = require.resolve('../src/webdav/put.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && parent.filename === journalPath && request === 'node:fs') return fakeJournalFs;
  if (activeMocks && parent && parent.filename === putPath) {
    if (request === './put-receive') return activeMocks.putReceive;
    if (request === './put-upload') return activeMocks.putUpload;
    if (request === './upload-checkpoint') return activeMocks.uploadCheckpoint || { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts };
    if (request === './orphans') return activeMocks.orphans;
  }
  return originalLoad.apply(this, arguments);
};

const { OrphanDeleteJournal } = require(journalPath);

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

const OLD_PARTS = [
  { msgId: 701, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
  { msgId: 702, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
];

function buildEnv(t, { preserve = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-crashqueue-'));
  t.after(() => { journalFailAtTempWrite = 0; journalTempWriteCount = 0; activeMocks = null; fs.rmSync(dir, { recursive: true, force: true }); });
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  const deletedIds = [];
  let committedNodeParts = OLD_PARTS;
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
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
    orphans: {
      async deleteOrphanParts(_storage, _index, _log, parts) {
        deletedIds.push(...parts.map((part) => part.msgId));
        return [];
      },
    },
  };
  delete require.cache[putPath];
  const handlePut = require(putPath).handlePut;
  const ctx = {
    index: {
      get: (reqPath) => (reqPath === '/doc.bin'
        ? { path: '/doc.bin', type: 'file', parts: committedNodeParts }
        : null),
      putFile: (reqPath) => {
        if (reqPath !== '/doc.bin') return [];
        committedNodeParts = [{ msgId: 99, size: 7 }];
        return OLD_PARTS;
      },
    },
    storage: {},
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir,
    preserveReplacedParts: preserve,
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
  return { ctx, handlePut, logs, deletedIds, checkpointDir, dir };
}

// Invariants pinned here:
//  A) If ENOSPC prevents the durable pre-journal, the old index remains live
//     and the PUT fails closed; no in-memory queue can substitute for a crash witness.
//  B) If a later post-commit journal attempt fails, the durable pre-journal
//     still exists and the in-memory retry can safely drain it.
//  C) The preserve path never deletes replaced parts while draining its queue.

test('A: ENOSPC antes do commit bloqueia substituicao e preserva as partes antigas', async (t) => {
  const env = buildEnv(t);
  journalFailAtTempWrite = 1;
  const response = makeResponse();
  await assert.rejects(
    () => env.handlePut(env.ctx, makeRequest(), response, '/doc.bin'),
    (error) => error?.code === 'EORPHANJOURNALUNAVAILABLE',
  );
  assert.equal(response.status, undefined, 'nenhuma resposta de sucesso pode sair sem testemunha');
  assert.deepEqual(env.ctx.index.get('/doc.bin').parts.map((part) => part.msgId), [701, 702], 'o índice antigo permanece intacto');
  assert.deepEqual(env.deletedIds, [], 'nenhuma parte antiga pode ser apagada');
  const journalLogs = env.logs.filter((line) => line.includes('journal') || line.includes('jornalizar'));
  assert.ok(journalLogs.length >= 1, `ENOSPC nomeado no log (logs=${JSON.stringify(env.logs)})`);
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId);
  assert.deepEqual(journaled, [], 'sem persistência do journal, o commit não acontece');
});

test('B: falha pós-commit enfileira e drena preservacao sem apagar partes', async (t) => {
  const env = buildEnv(t, { preserve: true });
  // Two temp writes belong to the successful pre-journal (main + shadow);
  // fail the third, post-commit journal attempt. The finally-flush retries it.
  journalFailAtTempWrite = 3;
  const response = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
  assert.equal(response.status, 201);
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId).sort((a, b) => a - b);
  assert.deepEqual(env.deletedIds, [], 'preserve: partes nunca deletadas, so jornalizadas para o reap do chamador');
  assert.deepEqual(journaled, [701, 702], 'pre-journal duravel permanece e a fila de preservacao pode ser regravada');
});
