'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function enospc() {
  return Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
}

const flags = { renameFull: false, mkdirFull: false, rmFull: false, rmSyncFull: false, cbRmFull: false };
const realPromises = fs.promises;
function gatedPromises() {
  return {
    ...realPromises,
    rename: async (...args) => { if (flags.renameFull) throw enospc(); return realPromises.rename(...args); },
    mkdir: async (...args) => { if (flags.mkdirFull) throw enospc(); return realPromises.mkdir(...args); },
    rm: async (...args) => { if (flags.rmFull) throw enospc(); return realPromises.rm(...args); },
  };
}
const fakeJournalFs = { ...fs, promises: gatedPromises() };
const fakeCheckpointFs = { ...fs, promises: { ...gatedPromises(), mkdir: realPromises.mkdir } };
const fakeTempFs = { ...fs, rmSync: (...args) => { if (flags.rmSyncFull) throw enospc(); return fs.rmSync(...args); } };
const fakeReceiveFs = {
  ...fs,
  rm: (targetPath, options, callback) => {
    if (flags.cbRmFull) { callback(enospc()); return; }
    fs.rm(targetPath, options, callback);
  },
};

const orphanJournalPath = require.resolve('../src/webdav/orphan-journal.js');
const checkpointPath = require.resolve('../src/webdav/upload-checkpoint.js');
const tempFilesPath = require.resolve('../src/webdav/temp-files.js');
const putReceivePath = require.resolve('../src/webdav/put-receive.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && request === 'node:fs') {
    if (parent.filename === orphanJournalPath) return fakeJournalFs;
    if (parent.filename === checkpointPath) return fakeCheckpointFs;
    if (parent.filename === tempFilesPath) return fakeTempFs;
    if (parent.filename === putReceivePath) return fakeReceiveFs;
  }
  return originalLoad.apply(this, arguments);
};

const { OrphanDeleteJournal } = require(orphanJournalPath);
const { UploadCheckpointStore } = require(checkpointPath);
const { cleanupTempFiles } = require(tempFilesPath);
const { cleanupPutParts } = require(putReceivePath);
const { uploadEncryptedParts } = require('../src/webdav/put-upload.js');
const { UploadPool } = require('../src/webdav/upload-pool.js');

function resetFlags() {
  flags.renameFull = false;
  flags.mkdirFull = false;
  flags.rmFull = false;
  flags.rmSyncFull = false;
  flags.cbRmFull = false;
}

test('journal com rename ENOSPC limpa o temporário e mantém o journal anterior íntegro para a varredura seguinte', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-rename-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  const journal = new OrphanDeleteJournal(dir);
  await journal.record([{ msgId: 11 }]);
  flags.renameFull = true;
  await assert.rejects(journal.record([{ msgId: 12 }]), (err) => err && err.code === 'ENOSPC');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['orphan-deletes.json', 'orphan-deletes.json.shadow'], 'temporário da escrita atômica é removido quando o rename falha (sombra do seed permanece)');
  assert.deepEqual((await journal.load()).map((part) => part.msgId), [11], 'journal anterior fica intacto e legível');
  flags.renameFull = false;
  await journal.record([{ msgId: 12 }]);
  assert.deepEqual((await journal.load()).map((part) => part.msgId), [11, 12]);
});

test('journal com rename e rm ENOSPC nomeia o temporário retido no erro em vez de engolir a falha de remoção', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-rename-rm-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  const journal = new OrphanDeleteJournal(dir);
  await journal.record([{ msgId: 11 }]);
  flags.renameFull = true;
  flags.rmFull = true;
  await assert.rejects(
    journal.record([{ msgId: 12 }]),
    (err) => err && err.code === 'ENOSPC' && String(err.message).includes('.tmp'),
    'o erro precisa nomear o temporário retido para o resíduo ficar visível no log de quem chama',
  );
  assert.deepEqual((await journal.load()).map((part) => part.msgId), [11], 'journal anterior continua íntegro mesmo com o temporário retido');
  assert.ok(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), 'resíduo temporário documentado até o rm voltar a funcionar');
});

test('mkdir ENOSPC no primeiro uso do journal rejeita tipado sem criar diretório e se recupera quando o disco volta', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-mkdir-'));
  t.after(() => { resetFlags(); fs.rmSync(base, { recursive: true, force: true }); });
  const journalDir = path.join(base, 'checkpoints');
  const journal = new OrphanDeleteJournal(journalDir);
  flags.mkdirFull = true;
  await assert.rejects(journal.record([{ msgId: 21 }]), (err) => err && err.code === 'ENOSPC');
  assert.equal(fs.existsSync(journalDir), false);
  assert.deepEqual(await journal.load(), []);
  flags.mkdirFull = false;
  await journal.record([{ msgId: 21 }]);
  assert.deepEqual((await journal.load()).map((part) => part.msgId), [21]);
});

test('dropStaleCheckpoint com mkdir ENOSPC ao jornalizar aborta sem apagar nada e retém o checkpoint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-stale-mkdir-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tmpDir = path.join(dir, 'tmp');
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(checkpointDir, { recursive: true });
  const store = new UploadCheckpointStore(checkpointDir);
  await store.save({
    v: 1, publicationVersion: 1, reqPath: '/doc.bin', totalPlain: 999, partSizeMib: 1, contentSha256: 'a'.repeat(64),
    fileId: 'stale-file', wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    ref: { type: 'channel', id: 7 },
    parts: [{ partIndex: 0, msgId: 77, plainSize: 100, encSize: 112 }],
  });
  let deleteAttempts = 0;
  const logs = [];
  const ctx = {
    storage: {
      async uploadFile() { return { msgId: 500, size: 16 }; },
      async deleteMessages() { deleteAttempts++; },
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
    _track: () => ({ id: 'up-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} }),
    _untrack() {},
    registerTransferControl() {},
  };
  const partFile = path.join(tmpDir, 'part-mkdir.bin');
  fs.writeFileSync(partFile, Buffer.alloc(16, 1));
  const state = {
    fileId: 'file-mkdir', fileKey: Buffer.alloc(32, 3), wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1, partSizeMib: 1, contentSha256: 'c'.repeat(64), tmpId: 'mkdir',
    partsMeta: [{ filePath: partFile, stream: null, enc: null, partIndex: 0, plainSize: 16, encSize: 16 }],
    uploadedParts: [], ref: null, totalPlain: 16, totalEnc: 16, cur: null, nextPartIndex: 1, ends: [],
    recvAt: { id: 'recv', manualPaused: false },
  };
  flags.mkdirFull = true;
  await assert.rejects(uploadEncryptedParts(ctx, '/doc.bin', state, () => false), (err) => err && err.code === 'ENOSPC');
  assert.equal(deleteAttempts, 0, 'molde journal-before-delete: sem registro possível, nada é apagado');
  assert.deepEqual((await store.load('/doc.bin'))?.parts.map((part) => part.msgId), [77], 'checkpoint stale retido mantém o registro das partes');
  assert.ok(logs.some((line) => line.includes('Não consegui jornalizar checkpoint stale')));
});

test('cleanupPutParts com rm ENOSPC nomeia o temporário retido no log em vez de engolir a falha', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cleanup-put-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  const filePath = path.join(dir, 'parte.part');
  fs.writeFileSync(filePath, Buffer.alloc(10));
  const logs = [];
  flags.cbRmFull = true;
  cleanupPutParts(
    { _tmpInUse: new Set([filePath]), log: (...args) => logs.push(args.join(' ')) },
    [{ filePath }],
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(filePath), 'temporário fica retido enquanto o rm falha');
  assert.ok(logs.some((line) => line.includes(filePath)), 'a falha de remoção precisa ser nomeada no log com o caminho do temporário');
});

test('limpeza de boot com rmSync ENOSPC nomeia a falha no log e tenta de novo no ciclo seguinte', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cleanup-boot-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, 'orfa.part'), Buffer.alloc(10));
  const logs = [];
  const collectLog = (...args) => logs.push(args.join(' '));
  flags.rmSyncFull = true;
  const failedResult = cleanupTempFiles(dir, new Set(), collectLog);
  assert.deepEqual(failedResult, { arquivos: 0, bytes: 0 });
  assert.ok(fs.existsSync(path.join(dir, 'orfa.part')));
  assert.ok(logs.some((line) => line.includes('Não consegui remover')), 'falha de remoção no boot precisa ser nomeada, não contada como zero silencioso');
  flags.rmSyncFull = false;
  const recoveredResult = cleanupTempFiles(dir, new Set(), collectLog);
  assert.deepEqual(recoveredResult, { arquivos: 1, bytes: 10 });
  assert.equal(fs.existsSync(path.join(dir, 'orfa.part')), false);
});

test('checkpoint com rename e rm ENOSPC nomeia o temporário retido no erro do save', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-checkpoint-rename-rm-'));
  t.after(() => { resetFlags(); fs.rmSync(dir, { recursive: true, force: true }); });
  const store = new UploadCheckpointStore(dir);
  flags.renameFull = true;
  flags.rmFull = true;
  await assert.rejects(
    store.save({
      v: 1, reqPath: '/doc.bin', totalPlain: 7, partSizeMib: 1, contentSha256: 'b'.repeat(64),
      fileId: 'f-rename', wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' }, ref: null,
      parts: [{ partIndex: 0, msgId: 31, plainSize: 7, encSize: 7 }],
    }),
    (err) => err && err.code === 'ENOSPC' && String(err.message).includes('.tmp'),
  );
  assert.ok(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), 'resíduo temporário documentado e nomeado no erro');
});
