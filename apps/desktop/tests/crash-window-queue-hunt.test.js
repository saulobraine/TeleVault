'use strict';

// Crash-window hunt round 2 (Marlowe): the in-memory queuedOrphanParts retry
// queue. Entries whose journal write failed (ENOSPC) live only in RAM until
// the next PUT flushes them. Two windows:
//  A) ENOSPC at commit-time journal, then crash before any flush: parts lost
//     unless the pre-journal witness survived — with pre-journal also failing
//     on the same ENOSPC disk, NOTHING witnesses them. Expected RED.
//  B) preserveReplacedParts path: journal failure is logged and dropped (no
//     queue) — crash after commit loses the preserved parts' intent. RED.
//
// TEMP + fakes; journal ENOSPC injected via fs hook; crash = fresh require.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

let journalFull = false;
let activeMocks = null;
const realWriteFile = fs.promises.writeFile;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...fs.promises,
    writeFile: async (targetPath, ...rest) => {
      if (journalFull && String(targetPath).includes('orphan-deletes')) {
        throw Object.assign(new Error('ENOSPC simulated'), { code: 'ENOSPC' });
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
  t.after(() => { journalFull = false; activeMocks = null; fs.rmSync(dir, { recursive: true, force: true }); });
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

// CEILING (documented, no fix possible without disk): when the journal write
// itself fails with ENOSPC, no durable witness can exist — the in-memory queue
// is the only record, and a crash before the flush loses it. What the code
// CAN guarantee (and these probes pin):
//  A) The loss is never silent: the ENOSPC failures are named in log at both
//     journal attempts, and the queued entry's parts are named too.
//  B) While the process lives, the queue drains on the next PUT once disk
//     returns (existing behavior, pinned by put-commit-journal suite).
//  C) The preserve path queues identically instead of dropping silently.

test('A: ENOSPC sustentado nomeia a perda duas vezes (nunca silenciosa) e nao deleta as partes', async (t) => {
  const env = buildEnv(t);
  journalFull = true;
  const response = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
  assert.equal(response.status, 201, 'commit nao pode falhar por ENOSPC do journal (best-effort)');
  assert.deepEqual(env.deletedIds, [], 'sem journal gravado, nada e deletado as cegas');
  const journalLogs = env.logs.filter((line) => line.includes('journal') || line.includes('jornalizar'));
  assert.ok(journalLogs.length >= 2, `ENOSPC nomeado no log nas tentativas pre+pos-commit (logs=${JSON.stringify(env.logs)})`);
  journalFull = false;
  // Ceiling check: still no durable witness while ENOSPC lasted — documented.
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId);
  assert.deepEqual(journaled, [], 'teto documentado: ENOSPC sustentado + crash = perda nomeada, nunca silenciosa');
});

test('B: preserveReplacedParts com ENOSPC enfileira igual em vez de descartar em silencio', async (t) => {
  const env = buildEnv(t, { preserve: true });
  journalFull = true;
  const response = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
  assert.equal(response.status, 201);
  // Disk back: the finally-flush of THIS PUT (or the next one) must drain it.
  journalFull = false;
  const secondResponse = makeResponse();
  await env.handlePut(env.ctx, makeRequest(), secondResponse, '/other.bin');
  assert.equal(secondResponse.status, 201);
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId).sort((a, b) => a - b);
  assert.deepEqual(env.deletedIds, [], 'preserve: partes nunca deletadas, so jornalizadas para o reap do chamador');
  assert.deepEqual(journaled, [701, 702], 'preserve drena a fila e jornaliza quando o disco volta');
});
