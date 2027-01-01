'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Api } = require('telegram');

const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { BotPool } = require('../src/telegram/bot-pool');
const { CHUNK_SIZE, UPLOAD_PART_SIZE } = require('../src/telegram/protocol');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFastPool(sender) {
  return new MediaDcConnectionPool({
    client: { getSender: async () => sender },
    lanes: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    jitterMs: 0,
  });
}

// Telegram's protocol limit applies to SaveBigFilePart too: each subpart is <=512 KiB.
test('P0: _uploadParts clamps legacy 2 MiB tuning to the Telegram 512 KiB limit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0-clamp-'));
  try {
    const size = 11 * 1024 * 1024; // > LARGE_FILE_THRESHOLD -> SaveBigFilePart
    const filePath = path.join(dir, 'big2048.bin');
    await writeFile(filePath, crypto.randomBytes(size));

    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.tuning = { ...tg.tuning, partSizeKib: 2048 };
    const requests = [];
    tg._mediaPool = makeFastPool({
      isConnected: () => true,
      async send(req) { requests.push(req); },
    });

    const stats = {};
    const handle = await tg._uploadParts(filePath, size, 'big2048.bin', null, stats);
    assert.ok(handle instanceof Api.InputFileBig);
    const configured = 512 * 1024;
    assert.equal(stats.partSize, configured, 'config legado de 2 MiB é normalizada para 512 KiB');
    assert.ok(stats.partCount <= 4000, 'nunca excede o limite de 4000 partes do Telegram');
    assert.equal(stats.partCount, Math.ceil(size / configured));
    assert.ok(requests.length === stats.partCount);
    assert.ok(requests.every((r) => r instanceof Api.upload.SaveBigFilePart));
    assert.ok(requests.every((r) => r.bytes.length <= configured));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0: double-buffering starts reading part N+1 while part N sender.send is still in flight under slow I/O', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0-dbuf-'));
  try {
    const size = 3 * 512 * 1024;
    const filePath = path.join(dir, 'slow.bin');
    await writeFile(filePath, crypto.randomBytes(size));

    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const timeline = [];
    const origRead = tg._readFileSlice.bind(tg);
    tg._readFileSlice = async (fh, p, begin, len) => {
      const partIdx = Math.floor(begin / (512 * 1024));
      timeline.push(`read-start:${partIdx}`);
      await sleep(20);
      const buf = await origRead(fh, p, begin, len);
      timeline.push(`read-end:${partIdx}`);
      return buf;
    };

    tg._mediaPool = makeFastPool({
      isConnected: () => true,
      async send(req) {
        timeline.push(`send-start:${req.filePart}`);
        await sleep(25);
        timeline.push(`send-end:${req.filePart}`);
      },
    });

    await tg._uploadParts(filePath, size, 'slow.bin');
    const readStart1 = timeline.indexOf('read-start:1');
    const sendEnd0 = timeline.indexOf('send-end:0');
    assert.ok(readStart1 !== -1 && sendEnd0 !== -1);
    assert.ok(readStart1 < sendEnd0, `expected read-start:1 (${readStart1}) before send-end:0 (${sendEnd0}): ${timeline.join(', ')}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0: BotPool rotates on simultaneous FLOOD_WAIT across N-1 bots, falls back to primary, and picks soonest recovery when all flooded', async () => {
  let nowMs = 10000;
  const makeSender = () => ({ isConnected: () => true, async send() {} });
  const primaryPool = new MediaDcConnectionPool({
    client: { getSender: async () => makeSender() },
    lanes: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    jitterMs: 0,
    now: () => nowMs,
  });

  const botPool = new BotPool({
    primaryPool,
    tokens: ['tok-1', 'tok-2', 'tok-3'],
    createBotClient: () => ({ getSender: async () => makeSender() }),
    lanesPerBot: 1,
    now: () => nowMs,
  });

  // Flood N-1 bots (bot-1, bot-2) -> must pick bot-3 immediately.
  botPool.reportFlood('bot-1', 20);
  botPool.reportFlood('bot-2', 30);
  assert.equal(botPool.selectBot().id, 'bot-3');

  // Flood all bots (bot-3 too) -> must fall back to primary.
  botPool.reportFlood('bot-3', 10);
  assert.equal(botPool.selectBot().id, 'primary');

  // Flood primary with 40s -> must pick entry with smallest rateLimitedUntil (bot-3 at +10s).
  botPool.reportFlood('primary', 40);
  assert.equal(botPool.selectBot().id, 'bot-3');

  // Advance clock past bot-3 recovery -> bot-3 is free again.
  nowMs += 11000;
  assert.equal(botPool.selectBot().id, 'bot-3');
});

test('P0: _uploadParts rotates immediately to another bot when bot-1 hits FLOOD_WAIT without sleeping 30s', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0-botrot-'));
  try {
    const size = 2 * 512 * 1024;
    const buf = crypto.randomBytes(size);
    const filePath = path.join(dir, 'rot.bin');
    await writeFile(filePath, buf);

    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const bot1Calls = [];
    const bot2Calls = [];

    const primaryCalls = [];
    const primaryPool = makeFastPool({ isConnected: () => true, async send(req) { primaryCalls.push(req); } });
    const botSenders = [
      {
        isConnected: () => true,
        async send(req) {
          bot1Calls.push(req.filePart);
          throw Object.assign(new Error('FLOOD_WAIT_30'), { seconds: 30 });
        },
      },
      {
        isConnected: () => true,
        async send(req) {
          bot2Calls.push(req);
        },
      },
    ];

    tg._botPool = new BotPool({
      primaryPool,
      tokens: ['tok-a', 'tok-b'],
      createBotPool: (_token, idx) => makeFastPool(botSenders[idx]),
    });

    const t0 = Date.now();
    const stats = {};
    await tg._uploadParts(filePath, size, 'rot.bin', null, stats);
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 2000, `expected fast rotation without 30s sleep, took ${elapsedMs}ms`);
    assert.ok(bot1Calls.length >= 1);
    assert.ok(bot2Calls.length >= 1, 'bot-2 must receive rotated part');
    assert.equal(bot2Calls.length + primaryCalls.length, 2, 'healthy workers (bot-2 + primary) complete all 2 parts');
    assert.equal(stats.floods, 1);
    for (const entry of tg._botPool.entries()) {
      assert.equal(entry.inFlight, 0, `${entry.id} should have inFlight === 0 after upload`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0: double-buffering prefetch disk read failure produces zero unhandledRejection and propagates error cleanly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0-prefetch-err-'));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const size = 2 * 512 * 1024;
    const filePath = path.join(dir, 'fail.bin');
    await writeFile(filePath, crypto.randomBytes(size));

    const tg = new TelegramStorage({
      apiId: 1,
      apiHash: 'x',
      log() {},
      tuning: { uploadLanes: 1, minIntervalMs: 0, startIntervalMs: 0, jitterMs: 0 },
    });
    const origRead = tg._readFileSlice.bind(tg);
    tg._readFileSlice = async (fh, p, begin, len) => {
      if (begin > 0) {
        throw new Error('EIO: disk read failed on prefetch');
      }
      return origRead(fh, p, begin, len);
    };
    tg._mediaPool = makeFastPool({
      isConnected: () => true,
      async send() {
        await sleep(25);
      },
    });

    await assert.rejects(
      () => tg._uploadParts(filePath, size, 'fail.bin'),
      /EIO: disk read failed on prefetch/,
    );
    await sleep(20);
    assert.equal(unhandled.length, 0, `expected zero unhandledRejection, got: ${unhandled.map(String).join('; ')}`);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0: BotPool resets bot inFlight to 0 after operation error and keeps bot selectable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0-boterr-'));
  try {
    const size = 512 * 1024;
    const filePath = path.join(dir, 'err.bin');
    await writeFile(filePath, crypto.randomBytes(size));

    const tg = new TelegramStorage({
      apiId: 1,
      apiHash: 'x',
      log() {},
      tuning: { uploadLanes: 1, minIntervalMs: 0, startIntervalMs: 0, jitterMs: 0 },
    });

    let failFirstBot = true;
    const primaryCalls = [];
    const primaryPool = makeFastPool({ isConnected: () => true, async send(req) { primaryCalls.push(req); } });
    const bot1Pool = makeFastPool({
      isConnected: () => true,
      async send() {
        if (failFirstBot) {
          throw new Error('FATAL_BOT_ERROR');
        }
      },
    });
    const bot2Pool = makeFastPool({ isConnected: () => true, async send() {} });

    tg._botPool = new BotPool({
      primaryPool,
      tokens: ['tok-1', 'tok-2'],
      createBotPool: (_token, idx) => (idx === 0 ? bot1Pool : bot2Pool),
    });

    await assert.rejects(
      () => tg._uploadParts(filePath, size, 'err.bin'),
      /FATAL_BOT_ERROR/,
    );

    const bot1 = tg._botPool.entries().find((entry) => entry.id === 'bot-1');
    assert.ok(bot1);
    assert.equal(bot1.inFlight, 0, 'bot-1 inFlight must return to 0 after error');
    const nextIds = [0, 1, 2].map(() => tg._botPool.selectBot().id);
    assert.ok(nextIds.includes('bot-1'), 'bot-1 must be selectable again when inFlight is 0');

    // Confirm bot-1 actually succeeds on subsequent operation.
    failFirstBot = false;
    await tg._uploadParts(filePath, size, 'err.bin');
    assert.equal(bot1.inFlight, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1: reader enables cdnSupported=true, decrypts FileCdnRedirect at non-zero offset, and falls back to cdnSupported=false on CDN failure', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const offset = CHUNK_SIZE; // 1 MiB (non-zero offset tests CTR counter adjustment)
  const plaintext = crypto.randomBytes(128);

  // Encrypt plaintext with AES-256-CTR at counter offset = offset / 16.
  const ctrIv = Buffer.from(iv);
  let carry = Math.floor(offset / 16);
  for (let i = ctrIv.length - 1; i >= 0 && carry > 0; i--) {
    const sum = ctrIv[i] + (carry & 0xff);
    ctrIv[i] = sum & 0xff;
    carry = Math.floor(carry / 256) + (sum >> 8);
  }
  const cipher = crypto.createCipheriv('aes-256-ctr', key, ctrIv);
  const encryptedCdn = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  const seenCdnFlags = [];
  let failCdn = false;
  const fallbackPlain = Buffer.from('origin-fallback-bytes');

  tg.peer = {};
  tg._getMessage = async () => ({
    id: 99,
    media: {
      document: { id: 1n, accessHash: 2n, fileReference: Buffer.from([1]), dcId: 2 },
    },
  });
  tg.client = {
    getSender: async (dcId) => ({ dcId }),
    invokeWithSender: async (req, sender) => {
      if (req instanceof Api.upload.GetFile) {
        seenCdnFlags.push(req.cdnSupported);
        if (req.cdnSupported) {
          return new Api.upload.FileCdnRedirect({
            dcId: 203,
            fileToken: Buffer.from('cdn-tok'),
            encryptionKey: key,
            encryptionIv: iv,
            fileHashes: [],
          });
        }
        return { bytes: fallbackPlain };
      }
      if (req instanceof Api.upload.GetCdnFile) {
        assert.equal(sender.dcId, 203);
        if (failCdn) throw new Error('CDN_TIMEOUT');
        return { bytes: encryptedCdn };
      }
      throw new Error('unexpected RPC');
    },
  };

  // 1. Successful CDN redirect + CTR decryption.
  const cdnResult = await tg._getChunk({ msgId: 99 }, offset, {});
  assert.deepEqual(cdnResult, plaintext);
  assert.deepEqual(seenCdnFlags, [true]);

  // 2. CDN failure -> automatic fallback to cdnSupported: false.
  seenCdnFlags.length = 0;
  failCdn = true;
  const fallbackResult = await tg._getChunk({ msgId: 99 }, offset, {});
  assert.deepEqual(fallbackResult, fallbackPlain);
  assert.deepEqual(seenCdnFlags, [true, false]);
});

test('P1: sequential read-ahead prefetches 2-4 MiB window and random seek does not block on pending read-ahead', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const totalSize = 6 * CHUNK_SIZE;
  const part = { msgId: 77, size: totalSize };

  let releaseSlowPrefetch;
  const slowPrefetchGate = new Promise((resolve) => { releaseSlowPrefetch = resolve; });
  const requestedOffsets = [];

  tg._getChunk = async (_part, offset) => {
    requestedOffsets.push(offset);
    // Simulate a slow read-ahead chunk at 2 MiB that hangs until explicitly released.
    if (offset === 2 * CHUNK_SIZE) {
      await slowPrefetchGate;
    }
    const buf = Buffer.alloc(CHUNK_SIZE);
    buf.writeUInt32BE(offset, 0);
    return buf;
  };

  // Sequential reads: chunk 0 then chunk 1 -> triggers read-ahead for 2, 3, 4 MiB.
  for await (const _chunk of tg.readRange(part, 0, CHUNK_SIZE - 1)) {}
  for await (const _chunk of tg.readRange(part, CHUNK_SIZE, 2 * CHUNK_SIZE - 1)) {}

  // Read-ahead should have requested offsets beyond 2 MiB (e.g. 2 MiB, 3 MiB, 4 MiB).
  assert.ok(requestedOffsets.includes(2 * CHUNK_SIZE));
  assert.ok(requestedOffsets.includes(3 * CHUNK_SIZE));
  assert.ok(requestedOffsets.includes(4 * CHUNK_SIZE));

  // Random seek to 5 MiB must complete immediately without waiting for slow 2 MiB read-ahead!
  const seekPromise = (async () => {
    const chunks = [];
    for await (const c of tg.readRange(part, 5 * CHUNK_SIZE, 5 * CHUNK_SIZE + 31)) {
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  })();

  const seekBuf = await Promise.race([
    seekPromise,
    sleep(300).then(() => { throw new Error('random seek blocked on read-ahead'); }),
  ]);
  assert.equal(seekBuf.readUInt32BE(0), 5 * CHUNK_SIZE);

  // Release the slow prefetch so no promises remain dangling.
  releaseSlowPrefetch();
  await sleep(10);
});

test('reader renova metadados após FILE_REFERENCE_EXPIRED e repete o mesmo intervalo', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const part = { chat: { type: 'channel', id: '123', hash: '999' }, msgId: 901, size: Buffer.byteLength('hydrated-range') };
  const references = [];
  let metadataCalls = 0;
  const makeMessage = (reference) => ({
    id: 901,
    media: { document: { id: 44n, accessHash: 55n, fileReference: Buffer.from(reference), dcId: 2 } },
  });
  tg.peer = {};
  tg.client = {
    getMessages: async () => [makeMessage(++metadataCalls === 1 ? 'old-ref' : 'fresh-ref')],
    getSender: async () => ({}),
    invokeWithSender: async (request) => {
      assert.ok(request instanceof Api.upload.GetFile);
      assert.equal(request.offset.toString(), '0');
      references.push(Buffer.from(request.location.fileReference).toString());
      if (references.length === 1) {
        throw Object.assign(new Error('400: FILE_REFERENCE_EXPIRED'), { errorMessage: 'FILE_REFERENCE_EXPIRED' });
      }
      return { bytes: Buffer.from('hydrated-range') };
    },
  };
  await tg._getMessage(part, false); // populate the stale metadata cache
  const state = {};
  const result = await tg._getChunk(part, 0, state);
  assert.deepEqual(result, Buffer.from('hydrated-range'));
  assert.deepEqual(references, ['old-ref', 'fresh-ref']);
  assert.equal(metadataCalls, 2, 'the stale cache entry must be replaced by one fresh metadata lookup');
  assert.equal(state.refRefresh, undefined, 'refresh state is local to this chunk and does not leak to sibling chunks');
  await tg.disconnect();
});

test('reader limits repeated expired-reference refreshes and returns a typed terminal error', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const state = {};
  const expired = Object.assign(new Error('FILE_REFERENCE_EXPIRED'), { errorMessage: 'FILE_REFERENCE_EXPIRED' });
  await tg._handleChunkError(expired, 0, state);
  await tg._handleChunkError(expired, 1, state);
  await assert.rejects(
    tg._handleChunkError(expired, 2, state),
    (error) => error.code === 'FILE_REFERENCE_REFRESH_EXHAUSTED',
  );
  assert.equal(state.refRefreshAttempts, 3);
  await tg.disconnect();
});
test('reader coalesces concurrent fresh metadata lookups without sharing stale cache', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const part = { chat: { type: 'channel', id: '321', hash: '654' }, msgId: 902, size: 64 };
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  tg.peer = {};
  tg.client = {
    getMessages: async () => {
      calls += 1;
      await gate;
      return [{
        id: 902,
        media: { document: { id: 1n, accessHash: 2n, fileReference: Buffer.from('new'), dcId: 2 } },
      }];
    },
  };
  const first = tg._getMessage(part, true);
  const second = tg._getMessage(part, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.strictEqual(a, b);
  await tg.disconnect();
});
test('reader parses Telegram FILE_MIGRATE code when the error object omits newDc', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  const state = {};
  await tg._handleChunkError(
    Object.assign(new Error('FILE_MIGRATE_4'), { errorMessage: 'FILE_MIGRATE_4' }),
    0,
    state,
  );
  assert.equal(state.dcId, 4);
  await tg.disconnect();
});