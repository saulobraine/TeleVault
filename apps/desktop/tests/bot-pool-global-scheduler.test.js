'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BotPool } = require('../src/telegram/bot-pool');
const { GlobalBotScheduler } = require('../src/telegram/global-bot-scheduler');

function makePool(scheduler, id = 'bot-1') {
  const primaryPool = { laneCount: 1, notifyFlood() {}, notifySuccess() {} };
  return new BotPool({
    primaryPool,
    primaryClient: { session: { save: () => 'stable-primary-session' } },
    primaryIdentity: 'stable-primary-session',
    bots: [{ id, name: id, token: 'same-secret-token' }],
    scheduler,
    sessionManager: {
      isBotDisabled: () => false,
      disableBot: () => {},
      async getOrCreateSession() {
        return { pool: primaryPool, client: { id } };
      },
    },
  });
}

test('BotPool instances share one reservation for the same stable bot credential', async () => {
  const scheduler = new GlobalBotScheduler();
  const firstPool = makePool(scheduler);
  const secondPool = makePool(scheduler, 'renamed-bot');
  const first = await firstPool.acquireEntry('bot-1', undefined, 'flow-a', 0);
  const firstReservation = firstPool.reservationFor(first);
  assert.ok(firstReservation);
  assert.match(firstReservation.botId, /^bot-[a-f0-9]{64}$/);

  let secondResolved = false;
  const secondPromise = secondPool.acquireEntry('renamed-bot', undefined, 'flow-b', 0).then((entry) => {
    secondResolved = true;
    return entry;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondResolved, false, 'the second pool must wait while the shared bot is reserved');
  firstPool.releaseEntry(first);
  const second = await secondPromise;
  assert.equal(secondPool.reservationFor(second).botKey, firstReservation.botKey);
  assert.equal(secondPool.reservationFor(second).botId, firstReservation.botId);
  secondPool.releaseEntry(second);
  assert.equal(scheduler.getSnapshot().active, 0);
});

test('BotPool propaga FLOOD_WAIT e desativação para todas as instâncias do scheduler', () => {
  let now = 1000;
  const scheduler = new GlobalBotScheduler(() => now);
  const firstPool = makePool(scheduler);
  const secondPool = makePool(scheduler, 'renamed-bot');
  firstPool.reportFlood('bot-1', 12);
  let snapshot = scheduler.getSnapshot();
  assert.equal(snapshot.bots[0].cooldownUntil, 13000);
  firstPool.disableBot('bot-1', 'permission denied');
  snapshot = scheduler.getSnapshot();
  assert.equal(snapshot.bots[0].enabled, false);
  now = 13000;
  assert.equal(scheduler.getSnapshot().bots[0].cooldownUntil, 13000);
  void secondPool;
});

test('BotPool persists a stable reservation alias across reconstructed pools', async () => {
  const scheduler = new GlobalBotScheduler();
  const firstPool = makePool(scheduler);
  const entry = await firstPool.acquireEntry('bot-1', undefined, 'durable-flow', 3);
  const reservation = firstPool.reservationFor(entry);
  firstPool.releaseEntry(entry, true);

  const reconstructedPool = makePool(scheduler, 'bot-1');
  const restored = await reconstructedPool.acquireEntry('bot-1', undefined, 'durable-flow', 3, reservation.reservationId);
  assert.equal(reconstructedPool.reservationFor(restored).reservationId, reservation.reservationId);
  reconstructedPool.releaseEntry(restored);
});


test('BotPool cancels a queued scheduler waiter without leaking a late reservation', async () => {
  const scheduler = new GlobalBotScheduler();
  const firstPool = makePool(scheduler);
  const secondPool = makePool(scheduler, 'renamed-bot');
  const active = await firstPool.acquireEntry('bot-1', undefined, 'active-flow', 0);
  let cancelled = false;
  let cancelListener;
  const cancellation = () => cancelled;
  cancellation.onCancel = (listener) => {
    cancelListener = listener;
    return () => { if (cancelListener === listener) cancelListener = undefined; };
  };
  const queued = secondPool.acquireEntry('renamed-bot', cancellation, 'queued-flow', 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.getSnapshot().queued, 1);
  cancelled = true;
  cancelListener();
  await assert.rejects(queued, (error) => error && error.code === 'ECONNABORTED');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.getSnapshot().queued, 0);
  assert.equal(scheduler.getSnapshot().active, 1);
  firstPool.releaseEntry(active);
  assert.equal(scheduler.getSnapshot().active, 0);
  scheduler.shutdown();
});
