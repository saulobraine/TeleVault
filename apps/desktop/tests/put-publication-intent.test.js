'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cryptoMod = require('../src/crypto');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');

function makeEnvironment() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pub-intent-'));
  const partPath = path.join(dir, 'part.bin');
  fs.writeFileSync(partPath, Buffer.alloc(32, 4));
  const masterKey = Buffer.alloc(32, 7);
  const active = new Map();
  let sequence = 0;
  const ctx = {
    active,
    storage: null,
    tmpDir: dir,
    checkpointDir: path.join(dir, 'checkpoints'),
    hooks: {},
    uploads: {
      acquire: async () => ({ paused: false, manualPaused: false, tracker: null, _resumeResolvers: [], resume() {}, pause() {}, setManualPause() { return false; }, async waitIfPaused() {} }),
      release() {},
    },
    log() {},
    onActivity() {},
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    _tmpInUse: new Set(),
    _track(type, name, total, relPath = '') {
      const tracker = {
        id: `tracker-${++sequence}`, type, name, path: relPath, total, done: 0,
        started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(),
        set(done) { this.done = Math.max(this.done, done); },
      };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) { active.delete(tracker.id); },
    registerTransferControl() {},
  };
  const makeState = (fileId) => {
    const fileKey = Buffer.alloc(32, fileId === 'file-first' ? 3 : 9);
    const plain = Buffer.alloc(32, 4);
    const encrypted = cryptoMod.encryptBlock(fileKey, plain, { fileId, partIndex: 0, blockIndex: 0, plainLen: plain.length });
    fs.writeFileSync(partPath, encrypted);
    return {
      fileId,
      fileKey,
      wrappedKey: cryptoMod.wrapFileKey(masterKey, fileKey, fileId),
      startEpoch: 1,
      partSizeMib: 1,
      contentSha256: 'a'.repeat(64),
      tmpId: `tmp-${fileId}`,
      partsMeta: [{ filePath: partPath, stream: null, enc: null, partIndex: 0, plainSize: 32, encSize: encrypted.length }],
      uploadedParts: [],
      ref: null,
      totalPlain: 32,
      totalEnc: 48,
      cur: null,
      nextPartIndex: 1,
      ends: [],
      recvAt: { id: `recv-${fileId}`, manualPaused: false },
    };
  };
  return { dir, ctx, makeState, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('PUT persists publication identity before SendMedia and reuses it after an ambiguous crash window', async () => {
  const env = makeEnvironment();
  try {
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const randomIds = [];
    const ownerIds = [];
    let firstAttempt = true;
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, randomId, preferredOwnerId, onOwnerSelected) {
        randomIds.push(randomId);
        const ownerId = preferredOwnerId ?? 'bot-1';
        ownerIds.push(preferredOwnerId ?? ownerId);
        assert.equal(typeof onOwnerSelected, 'function', `owner callback missing: args=${arguments.length}, preferredOwnerId=${String(preferredOwnerId)}`);
        await onOwnerSelected(ownerId);
        const intent = await store.load('/doc.bin');
        assert.ok(intent, 'publication intent must be durable before the remote RPC');
        assert.equal(intent.parts.length, 0, 'intent is saved before any part is acknowledged');
        assert.equal(intent.fileId, 'file-first');
        assert.equal(intent.pendingPublication.partIndex, 0);
        assert.equal(intent.pendingPublication.ownerId, ownerId);
        if (firstAttempt) {
          firstAttempt = false;
          throw Object.assign(new Error('ECONNRESET after remote acceptance'), { code: 'ECONNRESET' });
        }
        return { msgId: 91, size: 32 };
      },
      async deleteMessages() {},
    };

    await assert.rejects(
      uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('file-first'), () => false),
      /ECONNRESET/,
    );

    const resumed = env.makeState('new-random-file-id');
    await uploadEncryptedParts(env.ctx, '/doc.bin', resumed, () => false);

    assert.equal(resumed.fileId, 'file-first', 'resume restores the persisted operation fileId');
    assert.equal(randomIds.length, 2);
    assert.equal(randomIds[0], randomIds[1], 'retry must use the same messages.SendMedia.randomId');
    assert.deepEqual(ownerIds, ['bot-1', 'bot-1'], 'retry must stay on the Telegram account that owns the pending publication');
    assert.equal(resumed.pendingPublication, undefined, 'successful checkpoint clears the pending owner witness');
    assert.equal(resumed.uploadedParts[0].msgId, 91);
  } finally {
    env.cleanup();
  }
});

test('legacy checkpoint incompleto blocks automatic retry because it has no durable SendMedia identity', async () => {
  const env = makeEnvironment();
  try {
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const state = env.makeState('legacy-file');
    await store.save({
      v: 1,
      reqPath: '/doc.bin',
      totalPlain: state.totalPlain,
      partSizeMib: state.partSizeMib,
      contentSha256: state.contentSha256,
      fileId: state.fileId,
      wrappedKey: state.wrappedKey,
      ref: state.ref,
      parts: [],
    });
    let uploadCalls = 0;
    env.ctx.storage = {
      async uploadFile() { uploadCalls += 1; return { msgId: 99, size: 32 }; },
      async deleteMessages() {},
    };

    await assert.rejects(
      uploadEncryptedParts(env.ctx, '/doc.bin', state, () => false),
      (error) => error && error.code === 'ELEGACY_PUBLICATION_UNKNOWN',
    );
    assert.equal(uploadCalls, 0, 'legacy ambiguity must be blocked before any new SendMedia');
  } finally {
    env.cleanup();
  }
});
