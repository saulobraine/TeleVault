'use strict';

// Testes das filas assíncronas de envio e sincronização (rate limit / FLOOD_WAIT).
const test = require('node:test');
const assert = require('node:assert/strict');

const { SendQueue, splitIntoMediaGroups } = require('../src/send-queue');
const { parseFloodWait } = require('../src/flood');
const { TokenBucket } = require('../src/token-bucket');
const { ChatThrottle } = require('../src/chat-throttle');
const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { IndexSyncScheduler } = require('../src/index-sync-scheduler');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('waitFor: condição não satisfeita no tempo');
}

test('TokenBucket: libera o teto e depois bloqueia (clock injetado)', () => {
  let clock = 0;
  const bucket = new TokenBucket(3, () => clock);
  assert.equal(bucket.take(), true);
  assert.equal(bucket.take(), true);
  assert.equal(bucket.take(), true);
  assert.equal(bucket.take(), false);
  clock += 1000;
  assert.equal(bucket.take(), true);
});

test('ChatThrottle: intervalo por tipo de chat e pausa por flood', () => {
  const throttle = new ChatThrottle(1100, 3500);
  assert.equal(throttle.isBlocked('c', 'private', 0), false);
  throttle.markSent('c', 0);
  assert.equal(throttle.isBlocked('c', 'private', 500), true);
  assert.equal(throttle.isBlocked('c', 'private', 1200), false);
  throttle.markSent('c', 1000);
  assert.equal(throttle.isBlocked('c', 'group', 2000), true);
  throttle.pause('c', 9000);
  assert.equal(throttle.isBlocked('c', 'private', 8000), true);
  assert.equal(throttle.isBlocked('c', 'private', 9500), false);
});

test('parseFloodWait: extrai segundos de MTProto, Bot API e code 420/429', () => {
  assert.equal(parseFloodWait({ seconds: 14 }), 14);
  assert.equal(parseFloodWait({ errorMessage: 'FLOOD_WAIT_2' }), 2);
  assert.equal(parseFloodWait({ retry_after: 7 }), 7);
  assert.equal(parseFloodWait({ response: { statusCode: 429, body: { retry_after: 3 } } }), 3);
  assert.equal(parseFloodWait({ code: 420 }), 5);
  assert.equal(parseFloodWait(new Error('cabo desconectado')), null);
  assert.equal(parseFloodWait(null), null);
});

test('splitIntoMediaGroups: agrupa em blocos de até 10', () => {
  const media = Array.from({ length: 11 }, (_, i) => ({ kind: 'photo', value: i }));
  const groups = splitIntoMediaGroups(media, 10);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].length, 10);
  assert.equal(groups[1].length, 1);
});

test('SendQueue: FLOOD_WAIT reenfileira a mensagem sem perder nem duplicar', async () => {
  const sent = [];
  let failedOnce = false;
  const sender = {
    async sendMessage(_chatId, text) {
      if (!failedOnce) {
        failedOnce = true;
        const err = new Error('FLOOD_WAIT_0');
        err.seconds = 0.02;
        throw err;
      }
      sent.push(text);
    },
    async sendMediaGroup() {},
  };
  const queue = new SendQueue(sender, { floodMarginMs: 5, privateIntervalMs: 1, maxPerSecond: 1000 });
  queue.start();
  queue.enqueue({ id: 'm1', chatId: 'c1', kind: 'private', text: 'olá' });
  await waitFor(() => sent.length === 1);
  await queue.stop();
  assert.deepEqual(sent, ['olá']);
});

test('SendQueue: respeita o intervalo mínimo por chat privado', async () => {
  const starts = [];
  const sender = {
    async sendMessage(_chatId, _text) {
      starts.push(Date.now());
    },
    async sendMediaGroup() {},
  };
  const intervalMs = 40;
  const queue = new SendQueue(sender, { privateIntervalMs: intervalMs, maxPerSecond: 1000 });
  queue.start();
  queue.enqueue({ id: 'a', chatId: 'same', kind: 'private', text: '1' });
  queue.enqueue({ id: 'b', chatId: 'same', kind: 'private', text: '2' });
  await waitFor(() => starts.length === 2);
  await queue.stop();
  assert.ok(starts[1] - starts[0] >= intervalMs - 5, `gap ${starts[1] - starts[0]}ms`);
});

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

test('IndexSyncScheduler: debounce agrupa alterações em um único envio', async () => {
  let flushes = 0;
  const scheduler = new IndexSyncScheduler({ debounceMs: 25, maxWaitMs: 500, onFlush: async () => { flushes += 1; } });
  scheduler.markDirty();
  scheduler.markDirty();
  scheduler.markDirty();
  await waitFor(() => flushes === 1);
  await sleep(60);
  assert.equal(flushes, 1);
});

test('IndexSyncScheduler: max-wait força o envio sob fluxo contínuo', async () => {
  let flushes = 0;
  const scheduler = new IndexSyncScheduler({ debounceMs: 1000, maxWaitMs: 40, onFlush: async () => { flushes += 1; } });
  scheduler.markDirty();
  scheduler.markDirty();
  await waitFor(() => flushes === 1, 500);
  assert.equal(flushes, 1);
});

test('IndexSyncScheduler: single-flight dispara um único envio extra após concluir', async () => {
  let flushes = 0;
  let releaseFirst;
  const scheduler = new IndexSyncScheduler({
    debounceMs: 10,
    maxWaitMs: 500,
    onFlush: async () => {
      flushes += 1;
      if (flushes === 1) await new Promise((resolve) => { releaseFirst = resolve; });
    },
  });
  scheduler.markDirty();
  await waitFor(() => flushes === 1);
  scheduler.markDirty();
  releaseFirst();
  await waitFor(() => flushes === 2);
  await sleep(40);
  assert.equal(flushes, 2);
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

