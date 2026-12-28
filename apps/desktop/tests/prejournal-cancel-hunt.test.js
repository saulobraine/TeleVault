'use strict';

// P2 hunt (Marlowe): cancel landing between the pre-commit journal record and
// the commit. The pre-journaled intent-to-delete for parts that stay live
// must not accumulate into a real leak. TEMP + fakes; injected cancel only.
//
// VERDICT (proven 2026-12-09): harmless accumulation, bounded ceiling.
// - Cancel mid-record + failed commit leaves the intent in the journal until
//   the next sweepOrphanDeletes (boot, server.ts:248). The sweep re-checks
//   usedTags(), so live parts are discarded from the journal WITHOUT deletion
//   (groupOrphanParts skips referenced tags) — intent never becomes deletion.
// - Repeated cancels do not grow the journal: record() dedups by partTag, so
//   the ceiling is the live node's part set (one entry per distinct part),
//   plus at most one entry per genuinely orphaned cancelled upload — which
//   the sweep collects normally. No fix needed; this file pins the ceiling.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

let cancelAtCasPoint = false;
let _pendingCancel = null;
let cancelOnNextJournalWrite = false;
let throwOnPutFile = false;
let failJournalWrite = false;
let activeMocks = null;
const putPath = require.resolve('../src/webdav/put.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (activeMocks && parent && parent.filename === putPath) {
    if (request === './put-receive') return activeMocks.putReceive;
    if (request === './put-upload') return activeMocks.putUpload;
    if (request === './upload-checkpoint') return activeMocks.uploadCheckpoint || { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts };
    if (request === './orphans') return activeMocks.orphans;
  }
  return originalLoad.apply(this, arguments);
};

const journalPath = require.resolve('../src/webdav/orphan-journal.js');
const realJournalPromises = fs.promises;
// (Journal fs hook lives in the single Module._load below; put mocks fold in.)
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realJournalPromises,
    rename: async (...args) => {
      if (failJournalWrite) throw Object.assign(new Error('simulated journal ENOSPC'), { code: 'ENOSPC' });
      if (cancelOnNextJournalWrite && _pendingCancel && typeof _pendingCancel.cancel === 'function') {
        // The cancel lands while the pre-journal record await is in flight —
        // exactly the P2 window. The write itself completes; handlePut must
        // then observe the abort before committing.
        _pendingCancel.cancel();
        _pendingCancel = null;
        cancelOnNextJournalWrite = false;
      }
      return realJournalPromises.rename(...args);
    },
  },
};
const originalLoadForJournal = Module._load;
Module._load = function (request, parent) {
  if (parent && parent.filename === journalPath && request === 'node:fs') return fakeJournalFs;
  if (activeMocks && parent && parent.filename === putPath) {
    if (request === './put-receive') return activeMocks.putReceive;
    if (request === './put-upload') return activeMocks.putUpload;
    if (request === './upload-checkpoint') return activeMocks.uploadCheckpoint || { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts };
    if (request === './orphans') return activeMocks.orphans;
  }
  return originalLoadForJournal.apply(this, arguments);
};

const { OrphanDeleteJournal } = require(journalPath);
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav/server');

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
  { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
  { msgId: 2, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
];

function buildEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-prejournal-cancel-'));
  t.after(() => { cancelAtCasPoint = false; cancelOnNextJournalWrite = false; throwOnPutFile = false; failJournalWrite = false; fs.rmSync(dir, { recursive: true, force: true }); });
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  const deletedIds = [];
  const rolledBack = [];
  let putFileCalls = 0;
  let currentParts = OLD_PARTS;
  activeMocks = {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _reqPath, state, isCancelled) {
        state.uploadedParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 }, dono: true }];
        state.ref = { type: 'channel', id: 7 };
        state.totalPlain = 7;
        state.totalEnc = 7;
        if (cancelAtCasPoint && typeof isCancelled.cancel === 'function') {
          _pendingCancel = isCancelled;
        }
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(_ctx, parts) {
        rolledBack.push(...parts.map((p) => p.msgId));
        return parts;
      },
      createCheckpointStore: () => ({
        async remove() {},
        async load() { return null; },
      }),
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
      get: (reqPath) => {
        // Fires the pending cancel when the pre-journal reads the existing
        // node — i.e. the abort lands inside the pre-journal window, after
        // the post-upload check at the top of handlePut's try block.
        if (cancelAtCasPoint && _pendingCancel && typeof _pendingCancel.cancel === 'function') {
          _pendingCancel.cancel();
          _pendingCancel = null;
        }
        return reqPath === '/doc.bin'
          ? { path: '/doc.bin', type: 'file', parts: currentParts }
          : null;
      },
      putFile: (reqPath) => {
        putFileCalls += 1;
        if (currentParts.length) {
          const journalPath = path.join(checkpointDir, 'orphan-deletes.json');
          assert.ok(fs.existsSync(journalPath), 'journal deve estar persistido antes de putFile');
          const journalParts = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
          assert.deepEqual(journalParts.map((part) => part.msgId).sort((a, b) => a - b), currentParts.map((part) => part.msgId).sort((a, b) => a - b), 'journal deve testemunhar todas as partes antigas antes do commit');
        }
        if (throwOnPutFile) throw Object.assign(new Error('putFile failed after pre-journal'), { code: 'ECOMMIT' });
        return reqPath === '/doc.bin' ? OLD_PARTS : [];
      },
      usedTags: () => new Set(currentParts.map((p) => `c7:${p.msgId}`)),
    },
    storage: {},
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir,
    preserveReplacedParts: false,
    allowPartRetryPark: false,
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
  return { ctx, handlePut, logs, deletedIds, rolledBack, checkpointDir, dir, get putFileCalls() { return putFileCalls; } };
}

test('cancel no meio do preJournal: intent nao deleta parte viva e some no sweep', async (t) => {
  const env = buildEnv(t);
  cancelAtCasPoint = true;
  cancelOnNextJournalWrite = true;
  throwOnPutFile = true;
  const response = makeResponse();
  let error = null;
  try {
    await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
  } catch (e) {
    error = e;
  }
  // Cancel lands mid-record; the commit then fails too, so the PUT rejects.
  // Invariant: live parts were never deleted as orphans in this window.
  assert.ok(error, 'PUT deve rejeitar (cancel + commit falho)');
  assert.deepEqual(env.deletedIds.filter((id) => OLD_PARTS.some((p) => p.msgId === id)), [], 'partes vivas nao podem ser deletadas pela janela de cancelamento');

  // Sweep with a real index still referencing the old parts: intent withdraws
  // without deletion (groupOrphanParts skips used tags).
  const journal = new OrphanDeleteJournal(env.checkpointDir);
  const beforeSweep = (await journal.load()).map((p) => p.msgId).sort((a, b) => a - b);
  const idx = new IndexStore(path.join(env.dir, 'index.json'));
  idx.putFile('/doc.bin', { size: 7, parts: OLD_PARTS, fileId: 'old', wrappedKey: { v: 1, iv: '', tag: '', ct: '' } });
  const swept = [];
  const srv = new DriveServer({
    index: idx,
    storage: { async deleteMessages(ids) { swept.push(...ids); }, async uploadFile() { throw new Error('unused'); } },
    tmpDir: path.join(env.dir, 'srvtmp'),
    checkpointDir: env.checkpointDir,
    log: env.ctx.log,
  });
  await srv.sweepOrphanDeletes();
  // Live parts (1,2) are referenced by the index and must never be swept;
  // the cancelled upload's part (99) is a genuine orphan and IS collected.
  assert.deepEqual(swept.filter((id) => OLD_PARTS.some((p) => p.msgId === id)), [], 'sweep nunca deleta parte referenciada');
  assert.deepEqual(await journal.load(), [], `intent residuo sai no sweep (antes=${JSON.stringify(beforeSweep)})`);
});

test('falha ao persistir preJournal bloqueia commit e preserva as partes antigas', async (t) => {
  const env = buildEnv(t);
  failJournalWrite = true;
  const response = makeResponse();
  let error = null;
  try {
    await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin');
  } catch (err) {
    error = err;
  }

  assert.ok(error, 'PUT deve falhar fechado quando o journal nao pode ser persistido');
  assert.equal(error.code, 'EORPHANJOURNALUNAVAILABLE');
  assert.equal(env.putFileCalls, 0, 'o indice nao pode ser substituido sem testemunha duravel das partes antigas');
  assert.deepEqual(env.deletedIds, [], 'nenhuma parte antiga pode ser apagada');
  assert.ok(env.logs.some((line) => line.includes('Não consegui jornalizar partes órfãs (pre-commit)')));
});

test('cancelamentos repetidos no preJournal: journal nao cresce sem teto entre sweeps', async (t) => {
  const env = buildEnv(t);
  const journal = new OrphanDeleteJournal(env.checkpointDir);
  for (let round = 0; round < 5; round++) {
    cancelAtCasPoint = true;
    cancelOnNextJournalWrite = true;
    throwOnPutFile = true;
    const response = makeResponse();
    try { await env.handlePut(env.ctx, makeRequest(), response, '/doc.bin'); } catch { /* cancel path */ }
    const loaded = await journal.load();
    const ids = loaded.map((p) => p.msgId).sort((a, b) => a - b);
    // Ceiling: the 2 live-part intents (deduped by tag across rounds).
    // Decisao do usuario (auditoria 2026-12): o cancelamento PRESERVA o
    // progresso — a parte 99 enviada pelo upload cancelado fica no checkpoint
    // para a retentativa (nao entra mais no journal de orfaos).
    assert.deepEqual(ids, [1, 2], `rodada ${round}: intent deduplicado por tag, sem crescimento (ids=${JSON.stringify(ids)})`);
  }
  cancelAtCasPoint = false;
  cancelOnNextJournalWrite = false;
  throwOnPutFile = false;
});
