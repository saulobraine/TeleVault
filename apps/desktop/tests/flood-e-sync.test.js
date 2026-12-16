'use strict';

// Testes das filas assíncronas de envio e sincronização (rate limit / FLOOD_WAIT).
const test = require('node:test');
const assert = require('node:assert/strict');

const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('waitFor: condição não satisfeita no tempo');
}

test('ChunkRateLimiter: limita concorrência a 2 workers simultâneos', async () => {
  const limiter = new ChunkRateLimiter({ maxConcurrency: 2, minIntervalMs: 5, jitterMs: 0 });
  let active = 0;
  let maxActive = 0;
  const runTask = () => limiter.run(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(8);
    active -= 1;
  });
  await Promise.all(Array.from({ length: 6 }, runTask));
  assert.equal(maxActive, 2);
});

test('ChunkRateLimiter: cadência mínima entre inícios (clock determinístico)', async () => {
  let clock = 0;
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 2,
    minIntervalMs: 5,
    now: () => clock,
    sleep: (ms) => { clock += ms; return Promise.resolve(); },
  });
  const starts = [];
  for (let i = 0; i < 3; i += 1) {
    await limiter.run(async () => { starts.push(clock); });
  }
  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(starts[i] - starts[i - 1] >= 5, `cadência ${starts[i] - starts[i - 1]}ms`);
  }
});

test('ChunkRateLimiter: flood cai para 1 worker e aumenta o intervalo', () => {
  const limiter = new ChunkRateLimiter({ maxConcurrency: 2, minIntervalMs: 300, floodIntervalMs: 1500, cooldownMs: 60000 });
  assert.equal(limiter.currentConcurrency, 2);
  limiter.notifyFlood(14);
  assert.equal(limiter.currentConcurrency, 1);
  assert.equal(limiter.currentIntervalMs, 1500);
  assert.equal(limiter.stats().floods, 1);
});

const fakeSender = { isConnected: () => true, async send() {} };

test('MediaDcConnectionPool: acquire escolhe a lane menos ocupada', async () => {
  const pool = new MediaDcConnectionPool({
    client: { getSender: async () => fakeSender },
    lanes: 3,
    minIntervalMs: 0,
    startIntervalMs: 0,
    jitterMs: 0,
  });
  const a = await pool.acquire();
  const b = await pool.acquire();
  const c = await pool.acquire();
  assert.deepEqual([a.index, b.index, c.index].sort((x, y) => x - y), [0, 1, 2]);
  assert.equal(pool.stats().totalInFlight, 3);
  // A lane liberada volta a ser a menos ocupada.
  pool.release(b);
  const d = await pool.acquire();
  assert.equal(d.index, b.index);
  assert.equal(pool.stats().totalInFlight, 3);
  [a, c, d].forEach((lane) => pool.release(lane));
  assert.equal(pool.stats().totalInFlight, 0);
});

test('MediaDcConnectionPool: FLOOD_WAIT pausa o upload inteiro e aumenta o intervalo', async () => {
  let clock = 0;
  const pool = new MediaDcConnectionPool({
    client: { getSender: async () => fakeSender },
    lanes: 3,
    minIntervalMs: 100,
    startIntervalMs: 100,
    floodIntervalMs: 1500,
    floodMarginMs: 0,
    jitterMs: 0,
    cooldownMs: 0,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  const a = await pool.acquire();
  pool.release(a);
  pool.notifyFlood(10);
  const after = pool.stats();
  assert.equal(after.floods, 1);
  assert.equal(after.concurrency, 1); // regime conservador
  assert.ok(after.intervalMs >= 1500, `intervalo ${after.intervalMs}`);
  // O gate é global: TODAS as lanes refletem a mesma pausa.
  assert.ok(after.lanes.every((lane) => lane.pausedRemainingMs > 0));
  // O próximo envio espera o gate inteiro pelo retry_after + margem.
  const t0 = clock;
  const b = await pool.acquire();
  assert.ok(clock >= t0 + 10000, `esperou ${clock - t0}ms`);
  pool.release(b);
  // Expira a penalidade e o gate volta a liberar.
  clock += 2000;
  const c = await pool.acquire();
  pool.release(c);
});

