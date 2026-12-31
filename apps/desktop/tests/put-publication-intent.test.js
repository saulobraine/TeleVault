'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const cryptoMod = require('../src/crypto');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { GlobalBotScheduler } = require('../src/telegram/global-bot-scheduler');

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
    const committed = await store.load('/doc.bin');
    assert.equal(committed.v, 2, 'PUT persists the v2 journal');
    assert.equal(committed.publications[0].status, 'committed');
    assert.equal(committed.publications[0].msgId, 91);
    assert.equal(committed.parts[0].msgId, 91);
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
    assert.equal(saved.publications[0].status, 'committed');
    assert.equal(saved.publications[0].msgId, 123);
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


test('cross-process upload lock excludes a second process and is released after owner crash', async (t) => {
  const env = makeEnvironment();
  t.after(env.cleanup);
  const storePath = require.resolve('../src/webdav/upload-checkpoint');
  const childSource = `
    const { UploadCheckpointStore } = require(${JSON.stringify(storePath)});
    (async () => {
      const store = new UploadCheckpointStore(process.argv[1]);
      const release = await store.acquireOperationLock('/cross-process.bin');
      process.stdout.write('ACQUIRED\\n');
      process.stdin.resume();
      process.stdin.once('end', async () => {
        await release();
        process.exit(0);
      });
    })().catch((error) => {
      process.stdout.write('ERROR:' + (error.code || error.message) + '\\n');
      process.exit(2);
    });
  `;
  const startChild = () => {
    const child = spawn(process.execPath, ['-e', childSource, env.ctx.checkpointDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const ready = new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('child lock acquisition timed out')), 30000);
      child.stdout.on('data', () => {
        const line = stdout.split(/\r?\n/).find((entry) => entry.length > 0);
        if (!line) return;
        clearTimeout(deadline);
        if (line === 'ACQUIRED') resolve();
        else reject(new Error(`child failed to acquire: ${line}; ${stderr}`));
      });
      child.once('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`child exited before lock readiness: ${code}; ${stderr}`));
      });
    });
    return { child, ready };
  };

  const first = startChild();
  t.after(async () => {
    if (first.child.exitCode !== null || first.child.signalCode !== null) return;
    first.child.kill();
    await new Promise((resolve) => first.child.once('exit', resolve));
  });
  await first.ready;
  // The lease age is deliberately exceeded: a live process must never be
  // displaced merely because its upload is long-running or its event loop stalls.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childSource, env.ctx.checkpointDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, output, stderr }));
    child.once('error', reject);
  });
  assert.equal(second.code, 2);
  assert.match(second.output, /EUPLOADINPROGRESS/);

  first.child.kill();
  await new Promise((resolve, reject) => {
    first.child.once('exit', resolve);
    first.child.once('error', reject);
  });

  // Several processes race to recover the same dead-owner lock. Exactly one
  // may become the next owner; all others must observe that new live owner.
  const contenders = Array.from({ length: 4 }, () => startChild());
  for (const candidate of contenders) {
    t.after(async () => {
      if (candidate.child.exitCode !== null || candidate.child.signalCode !== null) return;
      candidate.child.kill();
      await new Promise((resolve) => candidate.child.once('exit', resolve));
    });
  }
  const outcomes = await Promise.all(contenders.map(async (candidate) => {
    try {
      await candidate.ready;
      return { candidate, acquired: true };
    } catch (error) {
      return { candidate, acquired: false, error };
    }
  }));
  const winners = outcomes.filter((outcome) => outcome.acquired);
  const losers = outcomes.filter((outcome) => !outcome.acquired);
  assert.equal(winners.length, 1, 'recovery mutex must serialize stale-lock reclaimers');
  assert.equal(losers.length, 3, 'all losing reclaimers must observe the new owner');
  for (const loser of losers) {
    assert.match(loser.error.message, /EUPLOADINPROGRESS/);
    if (loser.candidate.child.exitCode === null && loser.candidate.child.signalCode === null) {
      await new Promise((resolve) => loser.candidate.child.once('exit', resolve));
    }
  }
  const winner = winners[0].candidate;
  winner.child.kill();
  if (winner.child.exitCode === null && winner.child.signalCode === null) {
    await new Promise((resolve, reject) => {
      winner.child.once('exit', resolve);
      winner.child.once('error', reject);
    });
  }

  const recovered = new UploadCheckpointStore(env.ctx.checkpointDir);
  let release = null;
  const recoveryDeadline = Date.now() + 5000;
  while (!release && Date.now() < recoveryDeadline) {
    try {
      release = await recovered.acquireOperationLock('/cross-process.bin');
    } catch (error) {
      if (error.code !== 'EUPLOADINPROGRESS') throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  assert.equal(typeof release, 'function', 'kernel recovery mutex must release after owner crash');
  await release();
});

test('falha ao commitar journal após SendMedia confirmado recupera sem publicar novamente', async () => {
  const env = makeEnvironment();
  const checkpointModule = require('../src/webdav/upload-checkpoint');
  const originalCommit = checkpointModule.UploadCheckpointStore.prototype.commitPublication;
  let failCommit = true;
  let uploadCalls = 0;
  try {
    checkpointModule.UploadCheckpointStore.prototype.commitPublication = async function (...args) {
      if (failCommit) {
        failCommit = false;
        throw Object.assign(new Error('simulated durable commit failure'), { code: 'EIO' });
      }
      return originalCommit.apply(this, args);
    };
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, _randomId, _preferredOwnerId, onOwnerSelected, onPublicationState) {
        uploadCalls++;
        await onOwnerSelected('bot-1');
        await onPublicationState('sending');
        await onPublicationState('confirmed', 777);
        return { msgId: 777, size: 32 };
      },
      async deleteMessages() {},
    };
    await assert.rejects(uploadEncryptedParts(env.ctx, '/doc.bin', env.makeState('file-commit-failure'), () => false), /simulated durable commit failure/);
    const afterFailure = await new checkpointModule.UploadCheckpointStore(env.ctx.checkpointDir).load('/doc.bin');
    assert.equal(afterFailure.publicationState.status, 'confirmed');
    assert.equal(afterFailure.publicationState.msgId, 777);
    const resumed = env.makeState('replacement-file-id');
    await uploadEncryptedParts(env.ctx, '/doc.bin', resumed, () => false);
    assert.equal(uploadCalls, 1, 'confirmed SendMedia must not be repeated');
    assert.equal(resumed.uploadedParts[0].msgId, 777);
    const committed = await new checkpointModule.UploadCheckpointStore(env.ctx.checkpointDir).load('/doc.bin');
    assert.equal(committed.publications[0].status, 'committed');
    assert.equal(committed.parts[0].msgId, 777);
  } finally {
    checkpointModule.UploadCheckpointStore.prototype.commitPublication = originalCommit;
    env.cleanup();
  }
});


test('dispatcher publishes logical parts in parallel and commits out of order by partIndex', async () => {
  const env = makeEnvironment();
  try {
    const state = env.makeState('file-parallel-parts');
    const key = state.fileKey;
    const partsMeta = [];
    for (let partIndex = 0; partIndex < 3; partIndex++) {
      const filePath = path.join(env.dir, `part-${partIndex}.bin`);
      const encrypted = cryptoMod.encryptBlock(key, Buffer.alloc(32, partIndex + 1), {
        fileId: state.fileId, partIndex, blockIndex: 0, plainLen: 32,
      });
      fs.writeFileSync(filePath, encrypted);
      partsMeta.push({ filePath, stream: null, enc: null, partIndex, plainSize: 32, encSize: encrypted.length });
    }
    state.partsMeta = partsMeta;
    state.totalPlain = 96;
    state.totalEnc = partsMeta.reduce((sum, part) => sum + part.encSize, 0);
    state.nextPartIndex = 3;
    state.committedParts = new Map();
    state.pendingPublications = new Map();
    state.publicationStates = new Map();
    state.partProgressBytes = new Map();
    env.ctx.getLogicalPartConcurrency = () => 2;
    const scheduler = new GlobalBotScheduler();
    scheduler.registerBot({ id: 'bot-0', identity: 'parallel-token-0' });
    scheduler.registerBot({ id: 'bot-1', identity: 'parallel-token-1' });
    const active = new Set();
    const activeByBot = new Map();
    const usedBots = new Set();
    let peak = 0;
    let maxPerBot = 0;
    const starts = [];
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, randomId, _preferredOwnerId, onOwnerSelected, onPublicationState, publicationId, _reservationId, partIndex) {
        starts.push(partIndex);
        const reservation = await scheduler.acquire({ flowId: publicationId, partIndex });
        const botActive = (activeByBot.get(reservation.botId) || 0) + 1;
        activeByBot.set(reservation.botId, botActive);
        usedBots.add(reservation.botId);
        maxPerBot = Math.max(maxPerBot, botActive);
        active.add(partIndex);
        peak = Math.max(peak, active.size);
        await onOwnerSelected(reservation.botId, reservation.reservationId);
        await onPublicationState('sending');
        await new Promise((resolve) => setTimeout(resolve, partIndex === 0 ? 60 : 12));
        await onPublicationState('confirmed', 700 + partIndex);
        active.delete(partIndex);
        activeByBot.set(reservation.botId, activeByBot.get(reservation.botId) - 1);
        scheduler.release(reservation);
        assert.equal(typeof randomId, 'string');
        return { msgId: 700 + partIndex, size: 32 };
      },
      async deleteMessages() {},
    };
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    await uploadEncryptedParts(env.ctx, '/parallel.bin', state, () => false);
    const saved = await store.load('/parallel.bin');
    scheduler.shutdown();
    assert.equal(peak, 2, 'two logical parts must overlap');
    assert.equal(maxPerBot, 1, 'the scheduler must never run two logical parts on one bot');
    assert.equal(usedBots.size, 2, 'concurrent parts must use distinct bots');
    assert.deepEqual(starts, [0, 1, 2]);
    assert.deepEqual(saved.parts.map((part) => part.partIndex), [0, 1, 2]);
    assert.deepEqual(saved.parts.map((part) => part.msgId), [700, 701, 702]);
    assert.deepEqual(saved.publications.map((publication) => publication.status), ['committed', 'committed', 'committed']);
    assert.deepEqual(state.uploadedParts.map((part) => part.msgId), [700, 701, 702]);
  } finally {
    env.cleanup();
  }
});


test('dispatcher cancela waiter global apos falha e drena somente partes ja em voo', async () => {
  const env = makeEnvironment();
  const scheduler = new GlobalBotScheduler();
  try {
    const state = env.makeState('file-parallel-drain');
    const partsMeta = [];
    for (let partIndex = 0; partIndex < 3; partIndex++) {
      const filePath = path.join(env.dir, `drain-${partIndex}.bin`);
      const encrypted = cryptoMod.encryptBlock(state.fileKey, Buffer.alloc(32, partIndex + 1), {
        fileId: state.fileId, partIndex, blockIndex: 0, plainLen: 32,
      });
      fs.writeFileSync(filePath, encrypted);
      partsMeta.push({ filePath, stream: null, enc: null, partIndex, plainSize: 32, encSize: encrypted.length });
    }
    state.partsMeta = partsMeta;
    state.totalPlain = 96;
    state.totalEnc = partsMeta.reduce((sum, part) => sum + part.encSize, 0);
    state.nextPartIndex = 3;
    state.committedParts = new Map();
    state.pendingPublications = new Map();
    state.publicationStates = new Map();
    state.partProgressBytes = new Map();
    env.ctx.getLogicalPartConcurrency = () => 3;
    scheduler.registerBot({ id: 'drain-bot-0', identity: 'drain-token-0' });
    scheduler.registerBot({ id: 'drain-bot-1', identity: 'drain-token-1' });
    const active = new Set();
    const rpcStarted = [];
    let ambiguousReservation;
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, isCancelled, _wait, _randomId, _preferredOwnerId, onOwnerSelected, onPublicationState, publicationId, _reservationId, partIndex) {
        const controller = new AbortController();
        const dispose = isCancelled.onCancel?.(() => controller.abort());
        let reservation;
        try {
          reservation = await scheduler.acquire({ flowId: publicationId, partIndex, signal: controller.signal });
        } finally {
          dispose?.();
        }
        rpcStarted.push(partIndex);
        active.add(partIndex);
        await onOwnerSelected(reservation.botId, reservation.reservationId);
        await onPublicationState('sending');
        if (partIndex === 0) {
          await new Promise((resolve) => setTimeout(resolve, 8));
          await onPublicationState('unknown');
          active.delete(partIndex);
          ambiguousReservation = reservation;
          throw Object.assign(new Error('simulated ambiguous failure'), { code: 'ECONNRESET' });
        }
        await new Promise((resolve) => setTimeout(resolve, 55));
        await onPublicationState('confirmed', 800 + partIndex);
        active.delete(partIndex);
        scheduler.release(reservation);
        return { msgId: 800 + partIndex, size: 32 };
      },
      async deleteMessages() {},
    };
    await assert.rejects(uploadEncryptedParts(env.ctx, '/drain.bin', state, () => false), /simulated ambiguous failure/);
    assert.deepEqual(rpcStarted.sort(), [0, 1], 'queued part 2 must be cancelled before its first RPC');
    assert.equal(active.size, 0, 'all in-flight workers must settle before PUT rejects');
    assert.equal(scheduler.getSnapshot().queued, 0, 'internal abort removes the queued scheduler waiter');
    assert.equal(scheduler.getSnapshot().active, 1, 'ambiguous part retains its global reservation');
    assert.equal(state.committedParts.has(1), true, 'the sibling that confirmed while draining remains durably committed');
    const saved = await new UploadCheckpointStore(env.ctx.checkpointDir).load('/drain.bin');
    assert.equal(saved.publications.find((publication) => publication.partIndex === 0).status, 'unknown');
    assert.equal(saved.publications.find((publication) => publication.partIndex === 1).status, 'committed');
    assert.ok(ambiguousReservation);
  } finally {
    scheduler.shutdown();
    env.cleanup();
  }
});

test('pause and resume suspend all parallel part workers without dispatching the next index', async () => {
  const env = makeEnvironment();
  try {
    const state = env.makeState('file-parallel-pause');
    const partsMeta = [];
    for (let partIndex = 0; partIndex < 3; partIndex++) {
      const filePath = path.join(env.dir, `pause-${partIndex}.bin`);
      const encrypted = cryptoMod.encryptBlock(state.fileKey, Buffer.alloc(32, partIndex + 1), {
        fileId: state.fileId, partIndex, blockIndex: 0, plainLen: 32,
      });
      fs.writeFileSync(filePath, encrypted);
      partsMeta.push({ filePath, stream: null, enc: null, partIndex, plainSize: 32, encSize: encrypted.length });
    }
    state.partsMeta = partsMeta;
    state.totalPlain = 96;
    state.totalEnc = partsMeta.reduce((sum, part) => sum + part.encSize, 0);
    state.nextPartIndex = 3;
    state.committedParts = new Map();
    state.pendingPublications = new Map();
    state.publicationStates = new Map();
    state.partProgressBytes = new Map();
    env.ctx.getLogicalPartConcurrency = () => 2;
    let control;
    env.ctx.registerTransferControl = (_id, value) => { control = value; };
    let manuallyPaused = false;
    const pauseWaiters = [];
    env.ctx.uploads.acquire = async () => ({
      paused: false,
      manualPaused: false,
      tracker: null,
      _resumeResolvers: [],
      resume() { this.setManualPause(false); },
      pause() { this.setManualPause(true); },
      setManualPause(value) {
        const changed = manuallyPaused !== value;
        manuallyPaused = value;
        this.paused = value;
        this.manualPaused = value;
        if (!value) while (pauseWaiters.length) pauseWaiters.shift()();
        return changed;
      },
      async waitIfPaused() {
        if (!manuallyPaused) return;
        await new Promise((resolve) => pauseWaiters.push(resolve));
      },
    });
    const starts = [];
    let confirms = 0;
    let releaseStarted;
    let releaseToPauseWait;
    const twoStarted = new Promise((resolve) => { releaseStarted = resolve; });
    const beforePauseWait = new Promise((resolve) => { releaseToPauseWait = resolve; });
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, waitIfPaused, _randomId, _preferredOwnerId, onOwnerSelected, onPublicationState, _publicationId, _reservationId, partIndex) {
        await onOwnerSelected(`pause-bot-${partIndex}`, `pause-lease-${partIndex}`);
        await onPublicationState('sending');
        starts.push(partIndex);
        if (starts.length === 2) releaseStarted();
        await beforePauseWait;
        await waitIfPaused();
        confirms++;
        await onPublicationState('confirmed', 1000 + partIndex);
        return { msgId: 1000 + partIndex, size: 32 };
      },
      async deleteMessages() {},
    };
    const uploading = uploadEncryptedParts(env.ctx, '/parallel-pause.bin', state, () => false);
    await twoStarted;
    assert.ok(control);
    assert.equal(control.pause(), true);
    releaseToPauseWait();
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(confirms, 0, 'no active worker may confirm while the PUT is paused');
    assert.equal(starts.length, 2, 'the third part must not dispatch during pause');
    assert.equal(control.resume(), true);
    await uploading;
    assert.deepEqual(starts, [0, 1, 2]);
    assert.equal(confirms, 3);
    assert.deepEqual(state.uploadedParts.map((part) => part.msgId), [1000, 1001, 1002]);
  } finally {
    env.cleanup();
  }
});

test('definitive SendMedia rejection persists rejected state before safe owner reassignment', async () => {
  const env = makeEnvironment();
  try {
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const state = env.makeState('file-safe-owner-switch');
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, _randomId, _preferredOwnerId, onOwnerSelected, onPublicationState) {
        await onOwnerSelected('bot-denied', 'lease-denied');
        await onPublicationState('sending');
        await onPublicationState('rejected');
        const rejected = await store.load('/safe-switch.bin');
        assert.equal(rejected.publications[0].status, 'rejected');
        await onOwnerSelected('primary', 'lease-primary');
        const reassigned = await store.load('/safe-switch.bin');
        assert.equal(reassigned.publications[0].status, 'prepared');
        assert.equal(reassigned.publications[0].ownerId, 'primary');
        await onPublicationState('sending');
        await onPublicationState('confirmed', 990);
        return { msgId: 990, size: 32 };
      },
      async deleteMessages() {},
    };
    await uploadEncryptedParts(env.ctx, '/safe-switch.bin', state, () => false);
    const saved = await store.load('/safe-switch.bin');
    assert.equal(saved.publications[0].status, 'committed');
    assert.equal(saved.publications[0].ownerId, 'primary');
    assert.equal(saved.publications[0].msgId, 990);
  } finally {
    env.cleanup();
  }
});


test('resume with sparse committed parts retries only the unresolved index and restores sorted parts', async () => {
  const env = makeEnvironment();
  try {
    const state = env.makeState('file-sparse-resume');
    const partsMeta = [];
    for (let partIndex = 0; partIndex < 3; partIndex++) {
      const filePath = path.join(env.dir, `sparse-${partIndex}.bin`);
      const encrypted = cryptoMod.encryptBlock(state.fileKey, Buffer.alloc(32, partIndex + 2), {
        fileId: state.fileId, partIndex, blockIndex: 0, plainLen: 32,
      });
      fs.writeFileSync(filePath, encrypted);
      partsMeta.push({ filePath, stream: null, enc: null, partIndex, plainSize: 32, encSize: encrypted.length });
    }
    state.partsMeta = partsMeta;
    state.totalPlain = 96;
    state.totalEnc = partsMeta.reduce((sum, part) => sum + part.encSize, 0);
    state.nextPartIndex = 3;
    state.committedParts = new Map();
    state.pendingPublications = new Map();
    state.publicationStates = new Map();
    state.partProgressBytes = new Map();
    const store = new UploadCheckpointStore(env.ctx.checkpointDir);
    const randomId = require('../src/telegram/send-media').deriveSendMediaRandomId(state.fileId, 1);
    await store.save({
      v: 2, publicationVersion: 1, reqPath: '/sparse-resume.bin', totalPlain: 96,
      partSizeMib: 1, contentSha256: state.contentSha256, fileId: state.fileId,
      wrappedKey: state.wrappedKey, ref: null,
      parts: [
        { partIndex: 0, msgId: 900, plainSize: 32, encSize: partsMeta[0].encSize },
        { partIndex: 2, msgId: 902, plainSize: 32, encSize: partsMeta[2].encSize },
      ],
      publications: [
        { status: 'committed', partIndex: 0, randomId: '9000', ownerId: 'bot-0', msgId: 900 },
        { status: 'unknown', partIndex: 1, randomId, ownerId: 'bot-1', reservationId: 'lease-1' },
        { status: 'committed', partIndex: 2, randomId: '9002', ownerId: 'bot-2', msgId: 902 },
      ],
    });
    env.ctx.getLogicalPartConcurrency = () => 2;
    const sent = [];
    env.ctx.storage = {
      async uploadFile(_path, _name, _caption, _progress, _ref, _cancelled, _wait, suppliedRandomId, preferredOwnerId, onOwnerSelected, onPublicationState, _publicationId, preferredReservationId, partIndex) {
        sent.push({ partIndex, suppliedRandomId, preferredOwnerId, preferredReservationId });
        await onOwnerSelected(preferredOwnerId, preferredReservationId);
        await onPublicationState('sending');
        await onPublicationState('confirmed', 901);
        return { msgId: 901, size: 32 };
      },
      async deleteMessages() {},
    };
    await uploadEncryptedParts(env.ctx, '/sparse-resume.bin', state, () => false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].partIndex, 1);
    assert.equal(sent[0].suppliedRandomId, randomId);
    assert.equal(sent[0].preferredOwnerId, 'bot-1');
    assert.equal(sent[0].preferredReservationId, 'lease-1');
    assert.deepEqual(state.uploadedParts.map((part) => part.msgId), [900, 901, 902]);
    const saved = await store.load('/sparse-resume.bin');
    assert.deepEqual(saved.parts.map((part) => part.partIndex), [0, 1, 2]);
    assert.ok(saved.publications.every((publication) => publication.status === 'committed'));
  } finally {
    env.cleanup();
  }
});
