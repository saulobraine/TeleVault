'use strict';

// RED probe (Marlowe): crash between index commit and journaling of replaced
// parts. In handlePut, putFile() commits, then removeCheckpointBestEffort runs,
// then handleCommittedOldParts journals the old parts. A crash (or a thrown
// remove) in that window leaves the old parts referenced by NO local witness:
// journal empty, checkpoint gone. Fix: journal the replaced parts BEFORE the
// commit (record is intent-to-delete; the sweep re-checks usedTags, so a
// rolled-back commit never deletes live parts), then commit, then delete+discard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

let crashAfterPutFile = false;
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

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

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

function buildEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-crashcommit-'));
  t.after(() => { crashAfterPutFile = false; fs.rmSync(dir, { recursive: true, force: true }); });
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  const deletedMsgIds = [];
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
      createCheckpointStore: () => ({
        async remove() {},
        async load() { return null; },
      }),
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
    index: {
      get: (reqPath) => (reqPath === '/doc.bin'
        ? { path: '/doc.bin', type: 'file', parts: OLD_PARTS }
        : null),
      putFile: (reqPath) => {
        const old = reqPath === '/doc.bin' ? OLD_PARTS : [];
        if (crashAfterPutFile) {
          // Simulated process death immediately after the index commit lands
          // and before any post-commit stage (checkpoint remove, journal,
          // delete) can run. The throw escapes handlePut like a dead process
          // would — nothing further executes in this "process".
          throw Object.assign(new Error('simulated process death after commit'), { code: 'ECRASH' });
        }
        return old;
      },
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
  return { ctx, handlePut, logs, deletedMsgIds, checkpointDir };
}

test('crash logo apos o commit: oldParts ja jornalizadas sobrevivem p/ reap no boot', async (t) => {
  const env = buildEnv(t);
  crashAfterPutFile = true;
  const response = makeResponse();
  // Process "dies" right after putFile commit: handlePut rejects and no
  // post-commit stage (remove/journal/delete/discard) runs.
  await assert.rejects(() => env.handlePut(env.ctx, makeRequest(), response, '/doc.bin'));
  crashAfterPutFile = false;
  // Fresh boot view: who still witnesses the replaced part 1?
  const journal = new OrphanDeleteJournal(env.checkpointDir);
  const loaded = await journal.load();
  assert.deepEqual(loaded.map((p) => p.msgId), [1], 'oldParts jornalizadas antes do commit sobrevivem ao crash pos-commit');
});
