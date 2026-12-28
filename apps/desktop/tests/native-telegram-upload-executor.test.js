'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const rustCore = require('../src/native/rust-core');
const { uploadViaNativeExecutor } = require('../src/telegram/upload');

async function withNativeExecutorFixture(run, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tv-native-telegram-upload-'));
  const localPath = path.join(directory, 'native-large.bin');
  const size = 10 * 1024 * 1024 + 9;
  await writeFile(localPath, Buffer.alloc(size, 0x42));
  const calls = { enqueue: [], parts: [], events: [], media: 0, checkpointOwners: [], active: 0, maxActive: 0 };
  let transferId = null;

  class FakeNativeTransferExecutor {
    constructor(_attempts, journalPath, _initial, _max, _multiplier, callback, partDirectory) {
      calls.journalPath = journalPath;
      calls.partDirectory = partDirectory;
      this.callback = callback;
    }
    async enqueue(id, direction, totalBytes) {
      transferId = id;
      calls.enqueue.push({ id, direction, totalBytes });
    }
    async reportPartConfirmed(id, partIndex) {
      assert.equal(id, transferId);
      await new Promise((resolve) => setImmediate(resolve));
      calls.parts.push(partIndex);
      calls.events.push('part-ack');
    }
    async runNext(contextJson) {
      const envelope = JSON.parse(contextJson);
      const protocolContext = envelope.protocol;
      // Model the Rust store loading a previously confirmed sparse part.
      protocolContext.context.resumedParts = [0];
      const response = JSON.parse(await this.callback(JSON.stringify({
        schemaVersion: 1,
        transfer: { id: transferId },
        protocolContext,
      })));
      if (!response.ok) throw new Error(response.message);
      return JSON.stringify({
        id: transferId,
        status: 'completed',
        transferredBytes: response.confirmedBytes,
      });
    }
    close() { calls.closed = true; }
  }

  const originalLoadRustCore = rustCore.loadRustCore;
  const previousFlag = process.env.TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR;
  rustCore.loadRustCore = () => {
    if (options.loadError) throw new Error('NATIVE_MODULE_MISSING');
    return { NativeTransferExecutor: FakeNativeTransferExecutor };
  };
  process.env.TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR = '1';

  const storage = {
    _partCheckpointStore: {
      checkpointDir: path.join(directory, 'parts'),
      shouldTrack: () => true,
    },
    tuning: { partSizeKib: 512 },
    getDcId: () => 4,
    log() {},
    async _uploadParts(...args) {
      calls.active++;
      calls.maxActive = Math.max(calls.maxActive, calls.active);
      const options = args[9];
      calls.checkpointOwners.push(options.checkpointOwner);
      calls.plan = options.plan;
      assert.deepEqual(options.resumedParts, [0]);
      try {
        await args[8](1);
        if (options.failUpload) throw new Error('GRAMJS_UPLOAD_FAILED');
        return { parts: options.plan.partCount };
      } finally {
        calls.active--;
      }
    },
    async _sendMedia() {
      calls.media++;
      calls.events.push('media-confirmed');
      if (options.failMedia) throw new Error('GRAMJS_MEDIA_FAILED');
      return { id: 991, message: 'uploaded' };
    },
  };
  const owner = {
    id: 'bot-9',
    name: 'Bot 9',
    isPrimary: false,
    client: { session: { dcId: 4 } },
    pool: { laneCount: 3 },
  };

  try {
    await run({ storage, owner, localPath, size, calls, options });
  } finally {
    rustCore.loadRustCore = originalLoadRustCore;
    if (previousFlag === undefined) delete process.env.TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR;
    else process.env.TELEVAULT_RUST_CORE_TRANSFER_EXECUTOR = previousFlag;
    await rm(directory, { recursive: true, force: true });
  }
}

test('native Telegram adapter falls back before any remote operation when the native module is unavailable', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    const result = await uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', '', null, owner);
    assert.equal(result, null);
    assert.equal(calls.enqueue.length, 0);
    assert.equal(calls.parts.length, 0);
    assert.equal(calls.media, 0);
  }, { loadError: true });
});

test('native Telegram adapter owns sparse checkpoints and waits for part ack before media completion', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    const message = await uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', 'caption', { peer: 1 }, owner);
    assert.deepEqual(message, { id: 991, message: 'uploaded' });
    assert.equal(calls.enqueue.length, 1);
    assert.equal(calls.enqueue[0].direction, 'upload');
    assert.equal(calls.enqueue[0].totalBytes, size);
    assert.equal(calls.partDirectory, storage._partCheckpointStore.checkpointDir);
    assert.equal(calls.checkpointOwners[0], 'rust');
    assert.equal(calls.plan.trackParts, true);
    assert.equal(calls.plan.fileIdString.length > 0, true);
    assert.deepEqual(calls.parts, [1]);
    assert.deepEqual(calls.events, ['part-ack', 'media-confirmed']);
    assert.equal(calls.media, 1);
    assert.equal(calls.closed, true);
  });
});

test('native Telegram adapter preserves the original GramJS error and never reports success', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    storage._uploadParts = async (...args) => {
      calls.checkpointOwners.push(args[9].checkpointOwner);
      throw new Error('GRAMJS_UPLOAD_FAILED');
    };
    await assert.rejects(
      uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', '', null, owner),
      /GRAMJS_UPLOAD_FAILED/,
    );
    assert.equal(calls.media, 0);
    assert.equal(calls.closed, true);
  });
});

test('native Telegram adapter does not complete when the final media RPC fails', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    await assert.rejects(
      uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', '', null, owner),
      /GRAMJS_MEDIA_FAILED/,
    );
    assert.equal(calls.parts.length, 1);
    assert.equal(calls.media, 1);
    assert.equal(calls.closed, true);
  }, { failMedia: true });
});

test('native Telegram adapter serializes uploads that share the same checkpoint identity', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    const run = () => uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', '', null, owner);
    const [first, second] = await Promise.all([run(), run()]);
    assert.equal(first.id, 991);
    assert.equal(second.id, 991);
    assert.equal(calls.maxActive, 1, 'same checkpoint identity must have a single writer');
    assert.equal(calls.enqueue.length, 2);
  });
});

test('native Telegram adapter fails closed when partCheckpointKeyProvider is active', async () => {
  await withNativeExecutorFixture(async ({ storage, owner, localPath, size, calls }) => {
    storage._partCheckpointStore.keyProvider = {
      async resolveKey() {
        return { kid: 'cp-hmac-v2', key: Buffer.alloc(32, 0x5a) };
      },
    };
    const result = await uploadViaNativeExecutor(storage, localPath, size, 'native-large.bin', '', null, owner);
    assert.equal(result, null);
    assert.equal(calls.enqueue.length, 0);
    assert.equal(calls.parts.length, 0);
    assert.equal(calls.media, 0);
  });
});
