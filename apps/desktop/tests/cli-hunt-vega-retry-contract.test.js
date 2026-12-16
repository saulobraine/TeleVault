'use strict';
// H4 (crosscheck Onyx): dois contratos de retry convivem sem trava no caminho
// real — defaultIsRetryable permissivo no UploadCore (upload-core.ts:216,
// travado só com fakes do core) vs entrypoint CLI estrito
// (televault-cli.ts:932, retryable === true). Contrato afirmado na borda:
// no caminho REAL do entrypoint, erro de rede SEM flag não retenta
// (fail-fast, resume no próximo run); erro COM retryable:true retenta.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { executeCommand } = require('../scripts/televault-cli');

function makeDeps(dir, storage) {
  return {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    probeLocalSafety: async () => 'safe-local',
    masterKey: null,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
  };
}

function flakyStorage(errorFactory) {
  let nextMsgId = 1000;
  const state = { uploadCalls: 0, failuresLeft: 1, messages: new Map() };
  return {
    state,
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile(localPath) {
      state.uploadCalls++;
      if (state.failuresLeft > 0) {
        state.failuresLeft--;
        throw errorFactory();
      }
      const msgId = ++nextMsgId;
      state.messages.set(msgId, fs.readFileSync(localPath));
      return { msgId };
    },
    async *readRange(part, start, end) {
      const raw = state.messages.get(part.msgId);
      assert.ok(raw, `mensagem ${part.msgId} ausente no readRange de verificação`);
      yield raw.subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
}

async function runOnce(makeError) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-retry-'));
  const srcFile = path.join(dir, 'payload.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(64 * 1024));
  const storage = flakyStorage(makeError);
  const deps = makeDeps(dir, storage);
  try {
    let error = null;
    try {
      await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/p.bin' }, deps);
    } catch (err) {
      error = err;
    }
    return { dir, storage, error };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

test('H4 entrypoint: erro sem flag retryable NAO retenta (fail-fast, 1 tentativa)', { timeout: 20000 }, async () => {
  const { dir, storage, error } = await runOnce(() =>
    Object.assign(new Error('ECONNRESET: connection reset'), { code: 'ECONNRESET' }));
  try {
    assert.ok(error, 'upload deve rejeitar');
    assert.equal(storage.state.uploadCalls, 1,
      'sem retryable:true o entrypoint falha na 1a tentativa (contrato estrito da borda)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H4 entrypoint: erro com retryable:true retenta e conclui', { timeout: 20000 }, async () => {
  const { dir, storage, error } = await runOnce(() =>
    Object.assign(new Error('ECONNRESET: connection reset'), { code: 'ECONNRESET', retryable: true }));
  try {
    assert.equal(error, null, `upload com retryable:true deve concluir: ${error && error.message}`);
    assert.equal(storage.state.uploadCalls, 2, 'uma falha + uma nova tentativa');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
