'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { encryptBlock, decryptBlock, generateFileKey, wrapFileKey } = require('../src/crypto.js');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint.js');
const { UploadPool } = require('../src/webdav/upload-pool.js');
const { deriveSendMediaRandomId } = require('../src/telegram/send-media.js');

function enospc() {
  return Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
}

const flags = { reencRmFull: false };
const fakePutUploadFs = {
  ...fs,
  promises: {
    ...fs.promises,
    rm: async (targetPath, ...rest) => {
      if (flags.reencRmFull && String(targetPath).includes('.reenc')) throw enospc();
      return fs.promises.rm(targetPath, ...rest);
    },
  },
};
const putUploadPath = require.resolve('../src/webdav/put-upload.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && parent.filename === putUploadPath && request === 'node:fs') return fakePutUploadFs;
  return originalLoad.apply(this, arguments);
};
const { uploadEncryptedParts } = require(putUploadPath);

function buildResumeEnv(t, { corruptPart1 = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-reenc-rm-'));
  t.after(() => { flags.reencRmFull = false; fs.rmSync(dir, { recursive: true, force: true }); });
  const tmpDir = path.join(dir, 'tmp');
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(checkpointDir, { recursive: true });

  const masterKey = Buffer.alloc(32, 7);
  const keyA = generateFileKey();
  const fileIdA = crypto.randomUUID();
  const keyB = generateFileKey();
  const fileIdB = crypto.randomUUID();
  const plain0 = Buffer.alloc(16, 65);
  const plain1 = Buffer.alloc(16, 66);
  const enc0Size = encryptBlock(keyA, plain0, { fileId: fileIdA, partIndex: 0, blockIndex: 0 }).length;
  const enc1 = encryptBlock(keyB, plain1, { fileId: fileIdB, partIndex: 1, blockIndex: 0 });
  if (corruptPart1) enc1[enc1.length - 1] ^= 0xff;

  const part0Path = path.join(tmpDir, 'part0.bin');
  const part1Path = path.join(tmpDir, 'part1.bin');
  fs.writeFileSync(part0Path, Buffer.alloc(16, 9));
  fs.writeFileSync(part1Path, enc1);

  const contentSha256 = 'd'.repeat(64);
  const store = new UploadCheckpointStore(checkpointDir);
  const logs = [];
  const uploadedPaths = [];
  let capturedTracker = null;
  const ctx = {
    storage: {
      async uploadFile(filePath) {
        uploadedPaths.push(filePath);
        return { msgId: 900 + uploadedPaths.length, size: 16 };
      },
      async deleteMessages() {},
    },
    index: { get: () => null, usedTags: () => new Set() },
    tmpDir, checkpointDir, hooks: {},
    uploads: new UploadPool(2, () => {}),
    log: (...args) => logs.push(args.join(' ')),
    onActivity() {},
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    _tmpInUse: new Set(),
    _track: () => {
      capturedTracker = { id: 'up-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} };
      return capturedTracker;
    },
    _untrack() {},
    registerTransferControl() {},
  };
  const state = {
    fileId: fileIdB, fileKey: keyB, wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1, partSizeMib: 1, contentSha256, tmpId: 'reenc-test',
    partsMeta: [
      { filePath: part0Path, stream: null, enc: null, partIndex: 0, plainSize: 16, encSize: enc0Size },
      { filePath: part1Path, stream: null, enc: null, partIndex: 1, plainSize: 16, encSize: enc1.length },
    ],
    uploadedParts: [], ref: null, totalPlain: 32, totalEnc: enc0Size + enc1.length,
    cur: null, nextPartIndex: 2, ends: [],
    recvAt: { id: 'recv', manualPaused: false },
  };
  async function seedCheckpoint() {
    await store.save({
      v: 2, publicationVersion: 1, reqPath: '/doc.bin', totalPlain: 32, partSizeMib: 1, contentSha256,
      fileId: fileIdA, wrappedKey: wrapFileKey(masterKey, keyA, fileIdA), ref: null,
      parts: [{ partIndex: 0, msgId: 55, plainSize: 16, encSize: enc0Size }],
      publications: [{ status: 'prepared', partIndex: 1, randomId: deriveSendMediaRandomId(fileIdA, 1), ownerId: 'primary' }],
      pendingPublication: { partIndex: 1, ownerId: 'primary' },
    });
  }
  return {
    dir, ctx, state, store, logs, uploadedPaths, seedCheckpoint,
    part1Path, plain1, keyA, fileIdA,
    tracker: () => capturedTracker,
  };
}

test('rm do temporário .reenc falhando nomeia o temporário no log do servidor sem vazar para o erro do upload', async (t) => {
  const env = buildResumeEnv(t, { corruptPart1: true });
  await env.seedCheckpoint();
  flags.reencRmFull = true;
  const failure = await uploadEncryptedParts(env.ctx, '/doc.bin', env.state, () => false).then(() => null, (err) => err);
  assert.ok(failure, 'a falha original de reencriptação continua propagando');
  const reencTmpPath = `${env.part1Path}.reenc`;
  assert.ok(fs.existsSync(reencTmpPath), 'temporário .reenc fica retido enquanto o rm falha');
  assert.ok(
    env.logs.some((line) => line.includes('.reenc') && line.includes('part1.bin')),
    'a falha do rm precisa ser nomeada no log do servidor com o temporário',
  );
  assert.equal(String(failure.message).includes('.reenc'), false, 'o caminho do temporário não pode vazar para o erro (tracker/toast)');
  assert.equal(String(env.tracker()?.error ?? '').includes('.reenc'), false);
});

test('rm do .reenc com sucesso limpa o temporário sem linha de log e o upload retoma inalterado', async (t) => {
  const env = buildResumeEnv(t);
  await env.seedCheckpoint();
  await uploadEncryptedParts(env.ctx, '/doc.bin', env.state, () => false);
  assert.equal(env.logs.some((line) => line.includes('.reenc')), false, 'sucesso do rm não ganha linha de log');
  assert.equal(fs.existsSync(`${env.part1Path}.reenc`), false, 'temporário .reenc é consumido pelo rename');
  assert.deepEqual(env.state.uploadedParts.map((part) => part.msgId), [55, 901], 'parte retomada do checkpoint e parte reencriptada enviadas');
  const roundTripped = decryptBlock(env.keyA, fs.readFileSync(env.part1Path), {
    fileId: env.fileIdA, partIndex: 1, blockIndex: 0,
  });
  assert.deepEqual(roundTripped, env.plain1, 'conteúdo reencriptado continua íntegro');
});

test('falha de reencriptação com rm saudável não registra linha sobre o .reenc', async (t) => {
  const env = buildResumeEnv(t, { corruptPart1: true });
  await env.seedCheckpoint();
  await assert.rejects(uploadEncryptedParts(env.ctx, '/doc.bin', env.state, () => false));
  assert.equal(env.logs.some((line) => line.includes('.reenc')), false, 'rm com sucesso segue silencioso como os demais caminhos');
  assert.equal(fs.existsSync(`${env.part1Path}.reenc`), false, 'temporário removido no caminho de falha');
});
