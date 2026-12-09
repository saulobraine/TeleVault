'use strict';
// Upload resume + cancel/rollback flows: real UploadCore, real TEMP source
// file as the PartReader backing, fake sender/remote, file-backed checkpoint
// store. Run B uses a fresh UploadCore instance over the same checkpoint dir
// to prove cross-instance resume.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadDesktopModule } = require('./paths');
const {
  RemoteStore,
  FakeSender,
  FilePartReader,
  FileCheckpointStore,
  RecordingDeleter,
  patternedBytes,
} = require('./fakes');

const { UploadCore, UploadCancelledError, UploadFailedError } = loadDesktopModule('src/cli/upload-core');
const MIB = 1024 * 1024;
const noSleep = async () => {};

function makeUploadCore({ reader, sender, deleter, checkpointStore }) {
  return new UploadCore({
    reader,
    sender,
    deleter,
    checkpointStore,
    sleep: noSleep,
    random: () => 0,
    now: Date.now,
  });
}

function sha256Hex(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function runUploadResume(ctx) {
  const dir = path.join(ctx.tempRoot, 'upload-resume');
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source.bin');
  const totalPlainSize = 5 * MIB + 123;
  fs.writeFileSync(sourcePath, patternedBytes(totalPlainSize));
  const contentDigest = sha256Hex(sourcePath);
  const checkpointKey = 'harness/upload-resume.bin';
  const checkpointStore = new FileCheckpointStore(path.join(dir, 'checkpoints'));
  const remote = new RemoteStore();
  const deleter = new RecordingDeleter(remote);
  const request = {
    checkpointKey,
    totalPlainSize,
    contentDigest,
    partSizeMib: 1,
    concurrency: 1,
    maxAttempts: 2,
    baseDelayMs: 1,
  };

  const failingSender = new FakeSender(remote, {
    failuresByPart: new Map([[3, Infinity]]),
  });
  const coreA = makeUploadCore({
    reader: new FilePartReader(sourcePath),
    sender: failingSender,
    deleter,
    checkpointStore,
  });
  let firstError = null;
  try {
    await coreA.uploadFile(request);
  } catch (error) {
    firstError = error;
  }
  assert.ok(firstError instanceof UploadFailedError, 'run A deve falhar com UploadFailedError');
  assert.equal(firstError.failedPartIndex, 3);
  assert.deepEqual(firstError.completedParts.map((part) => part.partIndex), [0, 1, 2]);
  assert.ok(checkpointStore.has(checkpointKey), 'checkpoint deve persistir apos falha definitiva');
  const saved = await checkpointStore.loadCheckpoint(checkpointKey);
  assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0, 1, 2]);
  assert.equal(deleter.deletedMsgIds.length, 0, 'falha transiente nao apaga partes enviadas');

  const readerB = new FilePartReader(sourcePath);
  const healthySender = new FakeSender(remote);
  const coreB = makeUploadCore({ reader: readerB, sender: healthySender, deleter, checkpointStore });
  const result = await coreB.uploadFile(request);
  assert.equal(result.resumedParts, 3);
  assert.equal(result.sentParts, 3);
  assert.equal(result.parts.length, 6);
  assert.deepEqual(readerB.reads, [3, 4, 5], 'retomada le so as partes pendentes');
  const reassembled = Buffer.concat(
    result.parts.map((part) => remote.messages.get(part.msgId)),
  );
  assert.equal(reassembled.compare(fs.readFileSync(sourcePath)), 0, 'bytes reassemblados devem igualar a fonte');
  assert.equal(checkpointStore.has(checkpointKey), false, 'checkpoint deve ser limpo ao concluir');
  return {
    name: 'upload-resume',
    status: 'PASS',
    counts: {
      bytes: totalPlainSize,
      parts: result.parts.length,
      resumedParts: result.resumedParts,
      sentPartsRunB: result.sentParts,
      attemptsPart3RunA: failingSender.attemptsByPart.get(3),
      checkpointSaves: checkpointStore.saves,
      checkpointClears: checkpointStore.clears,
      elapsedMsRunB: result.elapsedMs,
    },
  };
}

async function runUploadCancel(ctx) {
  const dir = path.join(ctx.tempRoot, 'upload-cancel');
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source.bin');
  const totalPlainSize = 4 * MIB + 10;
  fs.writeFileSync(sourcePath, patternedBytes(totalPlainSize));
  const checkpointKey = 'harness/upload-cancel.bin';
  const checkpointStore = new FileCheckpointStore(path.join(dir, 'checkpoints'));
  const remote = new RemoteStore();
  const deleter = new RecordingDeleter(remote);
  const controller = new AbortController();
  const sender = new FakeSender(remote, {
    onSuccess: (plan) => {
      if (plan.partIndex === 1) controller.abort();
    },
  });
  const core = makeUploadCore({
    reader: new FilePartReader(sourcePath),
    sender,
    deleter,
    checkpointStore,
  });
  let error = null;
  try {
    await core.uploadFile({
      checkpointKey,
      totalPlainSize,
      contentDigest: sha256Hex(sourcePath),
      partSizeMib: 1,
      concurrency: 1,
      maxAttempts: 1,
      baseDelayMs: 1,
      signal: controller.signal,
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof UploadCancelledError, 'cancelamento deve virar UploadCancelledError');
  assert.equal(error.code, 'ECONNABORTED');
  assert.deepEqual(error.completedParts.map((part) => part.partIndex), [0, 1]);
  const sentMsgIds = sender.successes.map((entry) => entry.msgId);
  assert.deepEqual(deleter.deletedMsgIds, sentMsgIds, 'rollback deve apagar exatamente as partes enviadas');
  assert.equal(remote.messages.size, 0, 'remote fake deve ficar vazio apos rollback');
  assert.equal(checkpointStore.has(checkpointKey), false, 'cancelamento invalida o checkpoint');
  return {
    name: 'upload-cancel',
    status: 'PASS',
    counts: {
      bytes: totalPlainSize,
      sentBeforeCancel: sender.successes.length,
      deletedMsgIds: deleter.deletedMsgIds.length,
      remoteMessagesAfter: remote.messages.size,
      code: error.code,
    },
  };
}

module.exports = { runUploadResume, runUploadCancel };
