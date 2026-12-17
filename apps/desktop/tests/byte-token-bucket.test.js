const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { ByteTokenBucket } = require('../src/byte-token-bucket');
const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { TelegramStorage } = require('../src/telegram/storage');
const { BotSessionManager } = require('../src/telegram/bot-sessions');
const { BotPool } = require('../src/telegram/bot-pool');
const { acquireOwnerLane } = require('../src/telegram/upload-helpers');
require('../src/telegram/upload');

function makeVirtualClock() {
  let now = 1000;
  const sleeps = [];
  return {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms) => { now += ms; },
    sleeps,
  };
}

describe('ByteTokenBucket', () => {
  it('0 = ilimitado (consumes immediately without sleeping)', async () => {
    const clock = makeVirtualClock();
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    await bucket.consume(10 * 1024 * 1024);
    await bucket.consume(5 * 1024 * 1024);
    assert.equal(clock.sleeps.length, 0);
  });

  it('enforces bytes/s ceiling after controlled initial burst', async () => {
    const clock = makeVirtualClock();
    // 10 KiB/s, 1s burst = 10 KiB initial burst
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 10,
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });

    // Consume 10 KiB (burst) -> no sleep
    for (let i = 0; i < 10; i++) {
      await bucket.consume(1024);
    }
    assert.equal(clock.sleeps.length, 0);

    // Consume another 10 KiB -> must sleep ~1000ms total
    const start = clock.now();
    for (let i = 0; i < 10; i++) {
      await bucket.consume(1024);
    }
    const elapsedMs = clock.now() - start;
    assert.ok(elapsedMs >= 950 && elapsedMs <= 1050, `expected ~1000ms, got ${elapsedMs}ms`);
  });

  it('hot-dynamic setLimitKibPerSec(0) wakes pending waiter immediately without deadlock', async () => {
    let now = 0;
    let resolveSleep;
    const sleep = () => new Promise((resolve) => { resolveSleep = resolve; });
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 1, // 1 KiB/s
      burstSeconds: 1,
      now: () => now,
      sleep,
    });

    // Drain burst
    await bucket.consume(1024);

    // Start a large consume that would sleep 10s
    let finished = false;
    const pending = bucket.consume(10 * 1024).then(() => { finished = true; });

    await new Promise((r) => setImmediate(r));
    assert.equal(finished, false);

    // Hot-switch to unlimited (0)
    bucket.setLimitKibPerSec(0);
    await pending;
    assert.equal(finished, true);
    if (resolveSleep) resolveSleep();
  });

  it('no deadlock when chunk size exceeds bytesPerSec and callers are concurrent', async () => {
    const clock = makeVirtualClock();
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 100, // 100 KiB/s
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });

    // 4 concurrent 512 KiB chunks = 2048 KiB total (each > 100 KiB/s)
    await Promise.all([
      bucket.consume(512 * 1024),
      bucket.consume(512 * 1024),
      bucket.consume(512 * 1024),
      bucket.consume(512 * 1024),
    ]);

    assert.ok(clock.sleeps.length > 0);
  });

  it('integrates with ChunkRateLimiter and supports setByteLimitKibPerSec', async () => {
    const clock = makeVirtualClock();
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 10,
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });
    const limiter = new ChunkRateLimiter({
      maxConcurrency: 2,
      minIntervalMs: 0,
      startIntervalMs: 0,
      byteBucket: bucket,
      defaultChunkBytes: 10 * 1024,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.run(async () => 'ok1'); // uses 10 KiB burst
    await limiter.run(async () => 'ok2'); // sleeps ~1000ms
    assert.ok(clock.now() >= 2000);

    limiter.setByteLimitKibPerSec(0);
    const before = clock.now();
    await limiter.run(async () => 'ok3');
    assert.equal(clock.now(), before);
  });

  it('late _mediaPoolFor initialization picks up uploadLimitKibPerSec > 0', () => {
    const fakeStorage = Object.create(TelegramStorage.prototype);
    fakeStorage.client = {};
    fakeStorage.getDcId = () => 2;
    fakeStorage.log = () => {};
    fakeStorage.tuning = {
      uploadLanes: 2,
      minIntervalMs: 0,
      startIntervalMs: 0,
      maxIntervalMs: 1000,
      floodIntervalMs: 500,
      floodMarginMs: 100,
      jitterMs: 0,
      cooldownMs: 1000,
      increaseFactor: 2,
      decayFactor: 0.85,
      decayEvery: 6,
      uploadLimitKibPerSec: 256,
    };

    const pool = fakeStorage._mediaPoolFor();
    assert.equal(pool._gate.byteBucket.limitKibPerSec, 256);

    pool.setUploadLimitKibPerSec(512);
    assert.equal(fakeStorage._uploadByteBucketFor().limitKibPerSec, 512);
  });

  it('shared ByteTokenBucket enforces aggregate limit across primary pool and bot pool', async () => {
    const clock = makeVirtualClock();
    const sharedBucket = new ByteTokenBucket({
      limitKibPerSec: 10, // 10 KiB/s aggregate
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });

    const primaryPool = new MediaDcConnectionPool({
      client: {},
      lanes: 1,
      minIntervalMs: 0,
      startIntervalMs: 0,
      byteBucket: sharedBucket,
      now: clock.now,
      sleep: clock.sleep,
    });
    const botPool = new MediaDcConnectionPool({
      client: {},
      lanes: 1,
      minIntervalMs: 0,
      startIntervalMs: 0,
      byteBucket: sharedBucket,
      now: clock.now,
      sleep: clock.sleep,
    });

    // Exhaust 10 KiB burst on primaryPool
    await primaryPool.run(async () => 'p1', 10 * 1024);
    assert.equal(clock.sleeps.length, 0);

    // Next 10 KiB on botPool must sleep ~1000ms because bucket is shared
    const start = clock.now();
    await botPool.run(async () => 'b1', 10 * 1024);
    const elapsed = clock.now() - start;
    assert.ok(elapsed >= 950 && elapsed <= 1050, `expected ~1000ms aggregate throttle, got ${elapsed}ms`);
  });

  it('BotSessionManager.getOrCreateSession forwards _uploadByteBucketFor() to session factory', async () => {
    const fakeStorage = Object.create(TelegramStorage.prototype);
    fakeStorage.tuning = { uploadLimitKibPerSec: 128 };
    const sharedBucket = fakeStorage._uploadByteBucketFor();

    let receivedBucket = null;
    const manager = new BotSessionManager({
      apiId: 1,
      apiHash: 'hash',
      getTuning: () => fakeStorage.tuning,
      uploadByteBucket: sharedBucket,
      createSession: async (_token, opts) => {
        receivedBucket = opts.uploadByteBucket;
        return {
          client: {},
          pool: new MediaDcConnectionPool({
            client: {},
            lanes: 1,
            byteBucket: opts.uploadByteBucket,
          }),
        };
      },
    });

    const session = await manager.getOrCreateSession({ id: '1', name: 'bot1', token: 'tok1' });
    assert.strictEqual(receivedBucket, sharedBucket);
    assert.strictEqual(session.pool._gate.byteBucket, sharedBucket);
  });

  it('real-timer wakeup clears setTimeout handle without dangling timer', async () => {
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    const scheduled = [];
    const cleared = [];

    global.setTimeout = (fn, ms, ...args) => {
      const handle = origSetTimeout(fn, ms, ...args);
      scheduled.push({ handle, ms });
      return handle;
    };
    global.clearTimeout = (handle) => {
      cleared.push(handle);
      return origClearTimeout(handle);
    };

    try {
      const bucket = new ByteTokenBucket({ limitKibPerSec: 1, burstSeconds: 1 });
      await bucket.consume(1024); // drain burst

      const pending = bucket.consume(60 * 1024); // would sleep ~60s
      await new Promise((r) => origSetTimeout(r, 15));

      const longTimers = scheduled.filter((t) => t.ms >= 10_000);
      assert.equal(longTimers.length, 1);

      bucket.setLimitKibPerSec(0);
      await pending;

      assert.ok(cleared.includes(longTimers[0].handle), 'expected clearTimeout to be called for early-woken sleep timer');
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
    }
  });

  it('rate decrease clamps accumulated burst tokens to new burst ceiling', async () => {
    const clock = makeVirtualClock();
    const bucket = new ByteTokenBucket({
      limitKibPerSec: 100,
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });

    // Reduce rate from 100 KiB/s to 10 KiB/s: burst must clamp from 100 KiB to 10 KiB
    bucket.setLimitKibPerSec(10);

    await bucket.consume(10 * 1024);
    assert.equal(clock.sleeps.length, 0);

    await bucket.consume(1024);
    assert.equal(clock.sleeps.length, 1);
    assert.ok(clock.sleeps[0] >= 95 && clock.sleeps[0] <= 105, `expected ~100ms sleep, got ${clock.sleeps[0]}ms`);
  });

  it('guards NaN and Infinity in constructor limitKibPerSec and consume(bytes)', async () => {
    const clock = makeVirtualClock();
    const nanBucket = new ByteTokenBucket({
      limitKibPerSec: NaN,
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(nanBucket.limitKibPerSec, 0);
    assert.equal(nanBucket.bytesPerSec, 0);
    await nanBucket.consume(1024);
    assert.equal(clock.sleeps.length, 0);

    const infBucket = new ByteTokenBucket({
      limitKibPerSec: Infinity,
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(infBucket.limitKibPerSec, 0);
    assert.equal(infBucket.bytesPerSec, 0);

    const bucket = new ByteTokenBucket({
      limitKibPerSec: 10,
      burstSeconds: 1,
      now: clock.now,
      sleep: clock.sleep,
    });
    await bucket.consume(NaN);
    await bucket.consume(Infinity);
    await bucket.consume(-512);
    assert.equal(clock.sleeps.length, 0);

    // Burst must remain intact (10 KiB) and not poisoned by NaN
    await bucket.consume(10 * 1024);
    assert.equal(clock.sleeps.length, 0);
    await bucket.consume(1024);
    assert.equal(clock.sleeps.length, 1);
  });

  it('BotPool.acquire and acquireOwnerLane forward bytes to the underlying pool', async () => {
    const primaryAcquiredBytes = [];
    const ownerAcquiredBytes = [];

    const fakePrimaryPool = {
      laneCount: 1,
      acquire: async (bytes) => {
        primaryAcquiredBytes.push(bytes);
        return { index: 0, inFlight: 1 };
      },
      release: () => {},
    };
    const fakeOwnerPool = {
      laneCount: 1,
      acquire: async (bytes) => {
        ownerAcquiredBytes.push(bytes);
        return { index: 0, inFlight: 1 };
      },
      release: () => {},
    };

    const botPool = new BotPool({ primaryPool: fakePrimaryPool });
    const lease1 = await botPool.acquire(262144);
    assert.equal(primaryAcquiredBytes[0], 262144);
    botPool.release(lease1);

    await acquireOwnerLane(botPool, undefined, 524288);
    assert.equal(primaryAcquiredBytes[1], 524288);

    const explicitOwner = {
      id: 'bot-1',
      name: 'Bot 1',
      token: 'tok',
      isPrimary: false,
      pool: fakeOwnerPool,
      rateLimitedUntil: 0,
      inFlight: 0,
      floods: 0,
    };
    await acquireOwnerLane(botPool, explicitOwner, 131072);
    assert.equal(ownerAcquiredBytes[0], 131072);
  });
});
