'use strict';
// Regression: ChunkRateLimiter.enter/_acquire/_pace/_waitForSlot and
// ByteTokenBucket.consume were not cancellable. A cancelled PUT stayed parked
// behind the concurrency gate / cadence sleep / byte budget until the full wait
// elapsed (or forever with concurrent waiters, since releasing a slot only
// woke the head waiter). Cancellation must reject with ECONNABORTED, remove
// the dead waiter from the queue, and hand the slot to the next live waiter.
const test = require('node:test');
const assert = require('node:assert/strict');

const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { ByteTokenBucket } = require('../src/byte-token-bucket');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function none() {
  let cancelled = false;
  const fn = () => cancelled;
  fn.cancel = () => { cancelled = true; };
  return fn;
}

test('ChunkRateLimiter.enter rejeita waiter cancelado com ECONNABORTED', async () => {
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 0,
    jitterMs: 0,
  });
  const holder = limiter.enter();
  await holder;

  const cancelled = none();
  const waiting = limiter.enter(undefined, cancelled);
  await sleep(5);
  assert.equal(limiter.stats().waiters, 1);
  cancelled.cancel();
  limiter.leave();

  await assert.rejects(waiting, (err) => err.code === 'ECONNABORTED');
  assert.equal(limiter.stats().active, 0, 'slot must not be leaked');
  assert.equal(limiter.stats().waiters, 0, 'cancelled waiter must be removed');
});

test('ChunkRateLimiter.enter entrega o slot ao proximo waiter vivo apos cancelamento', async () => {
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 0,
    jitterMs: 0,
  });
  await limiter.enter();
  const cancelled = none();
  const dead = limiter.enter(undefined, cancelled);
  const alive = limiter.enter();
  await sleep(5);

  cancelled.cancel();
  limiter.leave();
  await assert.rejects(dead, (err) => err.code === 'ECONNABORTED');
  await Promise.race([
    alive,
    sleep(200).then(() => { throw new Error('waiter vivo ficou preso apos cancelamento do anterior'); }),
  ]);
  assert.equal(limiter.stats().active, 1);
  limiter.leave();
});

test('ChunkRateLimiter._pace cancela durante sleep de cadencia sem vazar slot', async () => {
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 2,
    minIntervalMs: 0,
    startIntervalMs: 60_000,
    maxIntervalMs: 60_000,
    jitterMs: 0,
  });
  await limiter.enter();
  limiter.leave();
  const cancelled = none();
  const paced = limiter.enter(undefined, cancelled);
  await sleep(10);
  cancelled.cancel();
  await assert.rejects(
    Promise.race([paced, sleep(500).then(() => { throw new Error('pace nao cancelou'); })]),
    (err) => err.code === 'ECONNABORTED',
  );
  assert.equal(limiter.stats().active, 0);
});

test('ChunkRateLimiter atualiza o orçamento global de concorrência sem interromper chunks ativos', async () => {
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 0,
    jitterMs: 0,
  });
  await limiter.enter();
  const second = limiter.enter();
  const third = limiter.enter();
  await sleep(5);
  assert.equal(limiter.stats().active, 1);
  limiter.setMaxConcurrency(3);
  await Promise.all([second, third]);
  assert.equal(limiter.stats().active, 3);

  limiter.setMaxConcurrency(1);
  const fourth = limiter.enter();
  await sleep(5);
  assert.equal(limiter.stats().active, 3, 'reduzir limite não interrompe operações em andamento');
  limiter.leave();
  limiter.leave();
  limiter.leave();
  await fourth;
  assert.equal(limiter.stats().active, 1);
  limiter.leave();
  assert.equal(limiter.stats().active, 0);
});

test('ByteTokenBucket.consume rejeita com ECONNABORTED durante espera e limpa waiter', async () => {
  const bucket = new ByteTokenBucket({ limitKibPerSec: 1, burstSeconds: 1 });
  await bucket.consume(1024); // drain burst
  const cancelled = none();
  const pending = bucket.consume(60 * 1024, cancelled);
  await sleep(10);
  cancelled.cancel();
  await assert.rejects(
    Promise.race([pending, sleep(500).then(() => { throw new Error('bucket nao cancelou'); })]),
    (err) => err.code === 'ECONNABORTED',
  );
  assert.equal(bucket._wakeWaiters.size, 0, 'waiter cancelado removido');
});
