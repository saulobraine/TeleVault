'use strict';

// Crash-window hunt (Marlowe): process dies between pipeline stages; a fresh
// store/journal instance must recover a consistent witness. Crash is simulated
// by stopping mid-sequence with fault injection — never by killing processes.
// TEMP + fakes only; never real profile/network/Telegram.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const tagsOf = (parts) => parts.map((p) => p.msgId).sort((a, b) => a - b);

function loadJournalWithFaults(faults) {
  // Fault-injecting fs for orphan-journal only (same pattern as sibling suites).
  const realPromises = fs.promises;
  const ctl = { calls: 0, faults };
  const fake = {
    ...fs,
    promises: {
      ...realPromises,
      rename: async (...args) => {
        ctl.calls += 1;
        const fault = faults.get(ctl.calls);
        if (fault === 'crash-before-rename') {
          // Process "dies" after tmp write, before rename: tmp stays, main untouched.
          throw Object.assign(new Error('simulated crash before rename'), { code: 'ECRASH' });
        }
        if (fault === 'eno-virtual') throw Object.assign(new Error('ENOSPC simulated'), { code: 'ENOSPC' });
        return realPromises.rename(...args);
      },
      rm: async (...args) => {
        const fault = faults.get(`rm:${String(args[0]).split('.').pop()}`);
        if (fault === 'crash-before-rm') throw Object.assign(new Error('simulated crash before rm'), { code: 'ECRASH' });
        return realPromises.rm(...args);
      },
    },
  };
  const journalPath = require.resolve('../src/webdav/orphan-journal.js');
  const originalLoad = Module._load;
  Module._load = function (request, parent) {
    if (parent && parent.filename === journalPath && request === 'node:fs') return fake;
    return originalLoad.apply(this, arguments);
  };
  delete require.cache[journalPath];
  const mod = require(journalPath);
  Module._load = originalLoad;
  return { mod, ctl };
}

test('crash entre tmp-write e rename do journal: principal antigo integro, tmp orfao varrido no boot', async (t) => {
  const dir = tempDir(t, 'tv-crashwin-a-');
  const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
  const seed = new OrphanDeleteJournal(dir);
  await seed.record([{ msgId: 8101, size: 1, encSize: 1 }]);

  const { mod, ctl } = loadJournalWithFaults(new Map([[1, 'crash-before-rename']]));
  const crashing = new mod.OrphanDeleteJournal(dir);
  await assert.rejects(() => crashing.record([{ msgId: 8102, size: 1, encSize: 1 }]));
  assert.ok(ctl.calls >= 1, 'rename foi tentado');

  // Fresh "boot": tmp sweep + load must see the last durable state only.
  const fresh = new OrphanDeleteJournal(dir);
  await fresh.sweepOrphanTmpFiles();
  assert.deepEqual(tagsOf(await fresh.load()), [8101], 'crash pre-rename nao pode aparecer nem rasgar');
  const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'sweep remove o tmp do crash');
});

test('crash apos journal-record, antes do checkpoint-remove: reload ve journal+checkpoint, reap idempotente', async (t) => {
  const dir = tempDir(t, 'tv-crashwin-b-');
  const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
  const { UploadCheckpointStore, checkpointPartsToIndexParts } = require('../src/webdav/upload-checkpoint');
  const part = { msgId: 8201, size: 5, encSize: 9, chat: { type: 'channel', id: 7 }, dono: true };
  const journal = new OrphanDeleteJournal(dir);
  await journal.record([part]);

  const store = new UploadCheckpointStore(dir);
  await store.save({
    v: 1, reqPath: '/doc.bin', totalPlain: 5, partSizeMib: 20,
    contentSha256: 'b'.repeat(64), fileId: 'f8201',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' },
    ref: { type: 'channel', id: 7 },
    parts: [{ partIndex: 0, msgId: 8201, plainSize: 5, encSize: 9, chat: { type: 'channel', id: 7 } }],
  });
  // Crash here: fresh instances only.
  const freshJournal = new OrphanDeleteJournal(dir);
  const freshStore = new UploadCheckpointStore(dir);
  assert.deepEqual(tagsOf(await freshJournal.load()), [8201], 'journal testemunha a parte');
  const cp = await freshStore.load('/doc.bin');
  assert.ok(cp, 'checkpoint ainda presente apos crash');
  assert.deepEqual(checkpointPartsToIndexParts(cp).map((p) => p.msgId), [8201], 'checkpoint e journal concordam');
  // Reap path: stale-drop journals again (idempotent by tag) then removes checkpoint.
  await freshJournal.record(checkpointPartsToIndexParts(cp));
  assert.deepEqual(tagsOf(await freshJournal.load()), [8201], 're-jornalizar nao duplica');
  await freshStore.remove('/doc.bin');
  assert.equal(await freshStore.load('/doc.bin'), null, 'checkpoint removido no reap');
});

test('crash apos checkpoint-remove, antes do rollback: journal sozinho sustenta o reap no boot', async (t) => {
  const dir = tempDir(t, 'tv-crashwin-c-');
  const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
  const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
  const part = { msgId: 8301, size: 5, encSize: 9, chat: { type: 'channel', id: 8 }, dono: true };
  await new OrphanDeleteJournal(dir).record([part]);
  const store = new UploadCheckpointStore(dir);
  await store.save({
    v: 1, reqPath: '/doc.bin', totalPlain: 5, partSizeMib: 20,
    contentSha256: 'c'.repeat(64), fileId: 'f8301',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' }, ref: null,
    parts: [{ partIndex: 0, msgId: 8301, plainSize: 5, encSize: 9, chat: { type: 'channel', id: 8 } }],
  });
  await store.remove('/doc.bin');
  // Crash before rollback deletes anything. Fresh boot must still see the part.
  const freshJournal = new OrphanDeleteJournal(dir);
  assert.deepEqual(tagsOf(await freshJournal.load()), [8301], 'journal e a unica testemunha e basta');
  assert.equal(await new UploadCheckpointStore(dir).load('/doc.bin'), null, 'sem checkpoint fantasma');
});

test('crash entre sombra-enqueue e sombra-rename: principal novo vence, sombra velha ignorada', async (t) => {
  const dir = tempDir(t, 'tv-crashwin-d-');
  const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
  const journal = new OrphanDeleteJournal(dir);
  await journal.record([{ msgId: 8401, size: 1, encSize: 1 }]);
  // Wait for first shadow to land, then record a second part and "crash"
  // before its shadow write completes (fresh instance reads main directly).
  for (let i = 0; i < 400 && !fs.existsSync(journal.shadowFilePath); i++) await sleep(5);
  await journal.record([{ msgId: 8402, size: 1, encSize: 1 }]);
  const fresh = new OrphanDeleteJournal(dir);
  assert.deepEqual(tagsOf(await fresh.load()), [8401, 8402], 'principal novo legivel dispensa a sombra');
});

test('crash entre commit e journal das oldParts: janela sem testemunha (sonda)', async (t) => {
  // Sequence in handlePut success path: putFile commits -> removeCheckpoint ->
  // handleCommittedOldParts journals oldParts -> deletes them. A crash after
  // putFile but before the journal record leaves NO witness: the index points
  // at the new parts and the old parts are referenced nowhere — never reaped,
  // never swept. This probe documents the window by reconstructing the state:
  // index already committed, journal empty, checkpoint gone.
  const dir = tempDir(t, 'tv-crashwin-e-');
  const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
  const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
  // Post-crash steady state reconstructed with fakes:
  const journal = new OrphanDeleteJournal(dir);
  assert.deepEqual(await journal.load(), [], 'journal nao testemunha as oldParts');
  assert.equal(await new UploadCheckpointStore(dir).load('/doc.bin'), null, 'checkpoint ja removido');
  // The old part (7777) exists on Telegram but in no local structure: no sweep
  // input exists. Asserting the absence is the finding.
  const names = fs.readdirSync(dir);
  assert.ok(!names.some((n) => n.includes('orphan')), 'nenhum arquivo local referencia a parte antiga: vazamento silencioso ate o proximo PUT do mesmo path (que nao re-jornaliza nada)');
});
