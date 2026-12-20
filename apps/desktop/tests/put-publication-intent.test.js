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
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, randomId, preferredOwnerId, onOwnerSelected, onPublicationState) {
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
        assert.equal(intent.publicationState.status, firstAttempt ? 'prepared' : 'unknown');
        await onPublicationState('sending');
        assert.equal((await store.load('/doc.bin')).publicationState.status, 'sending');
        if (firstAttempt) {
          firstAttempt = false;
          await onPublicationState('unknown');
          assert.equal((await store.load('/doc.bin')).publicationState.status, 'unknown');
          throw Object.assign(new Error('ECONNRESET after remote acceptance'), { code: 'ECONNRESET' });
        }
        await onPublicationState('confirmed', 91);
        const confirmed = await store.load('/doc.bin');
        assert.equal(confirmed.publicationState.status, 'confirmed');
        assert.equal(confirmed.publicationState.msgId, 91);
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
    assert.equal(resumed.publicationState.status, 'committed');
    assert.equal(resumed.publicationState.msgId, 91);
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

test('confirmed SendMedia is promoted into checkpoint parts after a crash before part commit', async () => {
  const env = makeEnvironment();
  try {
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const firstState = env.makeState('file-confirmed');
    const randomId = require('../src/telegram/send-media').deriveSendMediaRandomId(firstState.fileId, 0);
    await store.save({
      v: 1, publicationVersion: 1, reqPath: '/doc.bin', totalPlain: firstState.totalPlain,
      partSizeMib: firstState.partSizeMib, contentSha256: firstState.contentSha256,
      fileId: firstState.fileId, wrappedKey: firstState.wrappedKey, ref: null, parts: [],
      pendingPublication: { partIndex: 0, ownerId: 'bot-1' },
      publicationState: { status: 'confirmed', partIndex: 0, randomId, ownerId: 'bot-1', msgId: 123 },
    });
    let uploadCalls = 0;
    env.ctx.storage = {
      async uploadFile() { uploadCalls++; return { msgId: 999, size: 32 }; },
      async deleteMessages() {},
    };
    const resumed = env.makeState('new-file-id');
    await uploadEncryptedParts(env.ctx, '/doc.bin', resumed, () => false);
    const saved = await store.load('/doc.bin');
    assert.equal(uploadCalls, 0, 'confirmed response is recovered without a second SendMedia');
    assert.equal(resumed.uploadedParts[0].msgId, 123);
    assert.equal(saved.parts[0].msgId, 123);
    assert.equal(saved.publicationState.status, 'committed');
    assert.equal(saved.pendingPublication, undefined);
  } finally {
    env.cleanup();
  }
});

test('two concurrent PUT attempts for the same path fail closed before a second publication', async () => {
  const env = makeEnvironment();
  try {
    let enterFirst;
    let releaseFirst;
    const firstEntered = new Promise((resolve) => { enterFirst = resolve; });
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, _randomId, _preferredOwnerId, onOwnerSelected, onPublicationState) {
        calls++;
        await onOwnerSelected('primary');
        await onPublicationState('sending');
        enterFirst();
        await firstGate;
        await onPublicationState('confirmed', 321);
        return { msgId: 321, size: 32 };
      },
      async deleteMessages() {},
    };
    const first = uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('file-race'), () => false);
    await firstEntered;
    await assert.rejects(
      uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('file-race'), () => false),
      (error) => error && error.code === 'EUPLOADINPROGRESS',
    );
    assert.equal(calls, 1, 'second request must not reach Telegram storage');
    releaseFirst();
    await first;
    assert.equal(calls, 1);
  } finally {
    env.cleanup();
  }
});

test('committed checkpoint survives post-index-commit cleanup failure without publishing the part again', async () => {
  const env = makeEnvironment();
  try {
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const state = env.makeState('file-post-commit');
    const randomId = require('../src/telegram/send-media').deriveSendMediaRandomId(state.fileId, 0);
    await store.save({
      v: 1, publicationVersion: 1, reqPath: '/doc.bin', totalPlain: state.totalPlain,
      partSizeMib: state.partSizeMib, contentSha256: state.contentSha256,
      fileId: state.fileId, wrappedKey: state.wrappedKey, ref: null,
      parts: [{ partIndex: 0, msgId: 456, plainSize: 32, encSize: state.partsMeta[0].encSize }],
      publicationState: { status: 'committed', partIndex: 0, randomId, ownerId: 'bot-1', msgId: 456 },
    });
    let uploadCalls = 0;
    env.ctx.storage = {
      async uploadFile() { uploadCalls++; return { msgId: 999, size: 32 }; },
      async deleteMessages() {},
    };

    await uploadEncryptedParts(env.ctx, '/doc.bin', state, () => false);

    assert.equal(uploadCalls, 0, 'a committed part in the durable checkpoint must not be sent again');
    assert.equal(state.uploadedParts.length, 1);
    assert.equal(state.uploadedParts[0].msgId, 456);
    const persisted = await store.load('/doc.bin');
    assert.equal(persisted.parts[0].msgId, 456, 'cleanup failure leaves a resumable committed witness');
    assert.equal(persisted.publicationState.status, 'committed');
  } finally {
    env.cleanup();
  }
});
