'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const cryptoMod = require('../src/crypto');
const { receiveAndEncryptPut, cleanupPutParts } = require('../src/webdav/put-receive');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { GlobalBotScheduler } = require('../src/telegram/global-bot-scheduler');

function makeSlot() {
  return {
    paused: false,
    manualPaused: false,
    tracker: null,
    _resumeResolvers: [],
    resume() {},
    pause() {},
    setManualPause() { return false; },
    async waitIfPaused() {},
  };
}

function decryptPart(fileKey, fileId, partIndex, encrypted) {
  const blocks = [];
  for (let offset = 0, blockIndex = 0; offset < encrypted.length; offset += cryptoMod.ENC_BLOCK_SIZE, blockIndex++) {
    const block = encrypted.subarray(offset, Math.min(encrypted.length, offset + cryptoMod.ENC_BLOCK_SIZE));
    blocks.push(cryptoMod.decryptBlock(fileKey, block, { fileId, partIndex, blockIndex }));
  }
  return Buffer.concat(blocks);
}

test('um único PUT divide o arquivo recebido e distribui partes reais por bots diferentes, com remontagem íntegra', async (t) => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-large-multibot-'));
  const temporaryDirectory = path.join(directory, 'parts');
  const checkpointDirectory = path.join(directory, 'checkpoints');
  await fsp.mkdir(temporaryDirectory, { recursive: true });
  t.after(async () => fsp.rm(directory, { recursive: true, force: true }));

  const fileId = 'large-file-multi-bot-integration';
  const fileKey = crypto.randomBytes(32);
  const masterKey = crypto.randomBytes(32);
  const source = crypto.randomBytes(3 * 1024 * 1024 + 333);
  const scheduler = new GlobalBotScheduler();
  for (let index = 0; index < 3; index++) {
    scheduler.registerBot({ id: `bot-${index + 1}`, identity: `integration-credential-${index + 1}` });
  }
  t.after(() => scheduler.shutdown());

  const activeBots = new Set();
  const assignments = [];
  const encryptedByPart = new Map();
  let nextMessageId = 100;
  let peakActive = 0;
  let trackerSequence = 0;
  const activeTrackers = new Map();

  const context = {
    tmpDir: temporaryDirectory,
    checkpointDir: checkpointDirectory,
    storage: {
      async uploadFile(localPath, _name, _caption, _progress, _ref, _cancelled, _waitIfPaused, _randomId, preferredOwnerId, onOwnerSelected, onPublicationState, publicationId, _preferredReservationId, partIndex) {
        const reservation = await scheduler.acquire({
          flowId: publicationId,
          partIndex,
          ...(preferredOwnerId ? { eligibleBotIds: [preferredOwnerId] } : {}),
        });
        assert.equal(activeBots.has(reservation.botId), false, 'um bot não pode publicar duas partes simultaneamente');
        activeBots.add(reservation.botId);
        peakActive = Math.max(peakActive, activeBots.size);
        assignments.push({ partIndex, botId: reservation.botId });
        try {
          await onOwnerSelected(reservation.botId, reservation.reservationId);
          await onPublicationState('sending');
          encryptedByPart.set(partIndex, await fsp.readFile(localPath));
          await new Promise((resolve) => setTimeout(resolve, 35));
          const msgId = nextMessageId++;
          await onPublicationState('confirmed', msgId);
          return { msgId, size: (await fsp.stat(localPath)).size };
        } finally {
          activeBots.delete(reservation.botId);
          scheduler.release(reservation);
        }
      },
      async deleteMessages() {},
    },
    hooks: {},
    uploads: {
      async acquire() { return makeSlot(); },
      release() {},
    },
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    getLogicalPartConcurrency: () => 3,
    _tmpInUse: new Set(),
    active: activeTrackers,
    _track(type, name, total, relativePath = '') {
      const tracker = {
        id: `tracker-${++trackerSequence}`, type, name, path: relativePath, total, done: 0,
        started: Date.now(), speedBps: 0, _sampleAt: Date.now(), _sampleDone: 0, _changedAt: Date.now(),
        set(done) { this.done = Math.max(this.done, done); },
      };
      activeTrackers.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) { activeTrackers.delete(tracker.id); },
    registerTransferControl() {},
    onActivity() {},
    log() {},
  };

  const request = new PassThrough();
  request.headers = { 'content-length': String(source.length) };
  request.url = '/large.bin';
  request.complete = false;
  const receiveState = {
    fileId,
    fileKey,
    wrappedKey: cryptoMod.wrapFileKey(masterKey, fileKey, fileId),
    startEpoch: 1,
    partSizeMib: 0,
    contentSha256: '',
    tmpId: 'single-source-put',
    partsMeta: [],
    uploadedParts: [],
    committedParts: new Map(),
    pendingPublications: new Map(),
    publicationStates: new Map(),
    partProgressBytes: new Map(),
    ref: null,
    totalPlain: 0,
    totalEnc: 0,
    cur: null,
    nextPartIndex: 0,
    ends: [],
    recvAt: { id: 'receive-tracker', manualPaused: false, set() {} },
    uploadTracker: null,
  };
  receiveState.uploadTracker = receiveState.recvAt;
  request.end(source);
  request.complete = true;

  await receiveAndEncryptPut(context, request, receiveState, () => false);
  assert.equal(receiveState.partsMeta.length, 4, 'um único body deve produzir quatro partes lógicas');
  assert.deepEqual(receiveState.partsMeta.map((part) => part.plainSize), [1024 * 1024, 1024 * 1024, 1024 * 1024, 333]);
  assert.equal(receiveState.partsMeta.reduce((sum, part) => sum + part.plainSize, 0), source.length);
  assert.equal(receiveState.contentSha256, crypto.createHash('sha256').update(source).digest('hex'));

  await uploadEncryptedParts(context, '/large.bin', receiveState, () => false);

  assert.equal(assignments.length, 4);
  assert.equal(new Set(assignments.map((entry) => entry.botId)).size, 3, 'as partes simultâneas do mesmo arquivo devem usar bots diferentes');
  assert.equal(peakActive, 3, 'até três partes devem se sobrepor no transporte');
  assert.equal(scheduler.getSnapshot().active, 0);
  assert.deepEqual(receiveState.uploadedParts.map((part) => part.msgId), [100, 101, 102, 103]);

  const restoredParts = receiveState.partsMeta.map((part) => {
    const encrypted = encryptedByPart.get(part.partIndex);
    assert.ok(encrypted, `parte ${part.partIndex} precisa ter sido enviada`);
    assert.equal(encrypted.length, part.encSize);
    return decryptPart(fileKey, fileId, part.partIndex, encrypted);
  });
  const restored = Buffer.concat(restoredParts);
  assert.deepEqual(restored, source, 'a remontagem ordenada por partIndex deve ser byte a byte idêntica à origem');
  assert.equal(crypto.createHash('sha256').update(restored).digest('hex'), receiveState.contentSha256);

  cleanupPutParts(context, receiveState.partsMeta);
});


