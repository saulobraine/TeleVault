'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GlobalBotScheduler } = require('../src/telegram/global-bot-scheduler');

test('GlobalBotScheduler garante capacidade global 1 para a mesma identidade em instâncias distintas', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'bot-a', identity: 'same-token' });
  scheduler.registerBot({ id: 'renamed-bot-a', identity: 'same-token' });

  const first = await scheduler.acquire({ flowId: 'put-1', partIndex: 0 });
  let secondResolved = false;
  const secondPromise = scheduler.acquire({ flowId: 'put-2', partIndex: 0 }).then((value) => {
    secondResolved = true;
    return value;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(secondResolved, false);
  assert.equal(scheduler.getSnapshot().active, 1);
  assert.equal(scheduler.release(first), true);
  const second = await secondPromise;
  assert.equal(second.botKey, first.botKey);
  assert.equal(scheduler.getSnapshot().active, 1);
  assert.equal(scheduler.release(second), true);
  assert.equal(scheduler.release(second), false);
  scheduler.shutdown();
});

test('GlobalBotScheduler alterna fluxos em round-robin sem monopolização', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'a', identity: 'a' });
  scheduler.registerBot({ id: 'b', identity: 'b' });
  const a1 = await scheduler.acquire({ flowId: 'file-a', partIndex: 0 });
  const b1 = await scheduler.acquire({ flowId: 'file-b', partIndex: 0 });
  const a2Promise = scheduler.acquire({ flowId: 'file-a', partIndex: 1 });
  const b2Promise = scheduler.acquire({ flowId: 'file-b', partIndex: 1 });
  scheduler.release(a1);
  scheduler.release(b1);
  const [a2, b2] = await Promise.all([a2Promise, b2Promise]);
  assert.notEqual(a2.botKey, b2.botKey);
  assert.equal(scheduler.getSnapshot().active, 2);
  scheduler.release(a2);
  scheduler.release(b2);
  scheduler.shutdown();
});

test('GlobalBotScheduler respeita cooldown e preserva a reserva até liberação segura', async () => {
  let now = 1000;
  const scheduler = new GlobalBotScheduler(() => now);
  scheduler.registerBot({ id: 'a', identity: 'a' });
  scheduler.registerBot({ id: 'b', identity: 'b' });
  scheduler.reportFloodWait('a', 20);
  const reservation = await scheduler.acquire({ flowId: 'flow', partIndex: 0 });
  assert.equal(reservation.botId, 'b');
  assert.equal(scheduler.release(reservation), true);

  scheduler.setBotEnabled('b', false);
  const queued = scheduler.acquire({ flowId: 'flow', partIndex: 1 });
  let resolved = false;
  void queued.then(() => { resolved = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resolved, false);
  now += 21_000;
  scheduler.setBotEnabled('a', true);
  // The clock is injected, so dispatch is explicitly woken by a health update.
  scheduler.setBotHealth('a', true);
  const recovered = await queued;
  assert.equal(recovered.botId, 'a');
  scheduler.release(recovered);
  scheduler.shutdown();
});

test('GlobalBotScheduler remove waiter on cancellation without releasing active reservations', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'a', identity: 'a' });
  const active = await scheduler.acquire({ flowId: 'one', partIndex: 0 });
  const controller = new AbortController();
  const waiting = scheduler.acquire({ flowId: 'two', partIndex: 0, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (error) => error && error.code === 'ECONNABORTED');
  assert.equal(scheduler.getSnapshot().queued, 0);
  assert.equal(scheduler.getSnapshot().active, 1);
  scheduler.release(active);
  scheduler.shutdown();
});

test('GlobalBotScheduler allows a later healthy registration to restore a previously disabled identity', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'pool-a-bot', identity: 'shared-token', enabled: false });
  scheduler.registerBot({ id: 'pool-b-bot', identity: 'shared-token', enabled: true, healthy: true });
  const reservation = await scheduler.acquire({ flowId: 'resume-flow', partIndex: 0 });
  assert.ok(reservation.botKey);
  assert.ok(scheduler.getSnapshot().bots[0].botIds.includes('pool-b-bot'));
  scheduler.release(reservation);
  scheduler.shutdown();
});

test('GlobalBotScheduler restaura lease dur�vel de forma idempotente e bloqueia nova parte', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'bot-a', identity: 'durable-token' });
  const restored = scheduler.restoreReservation({ reservationId: 'persisted-reservation-1', botId: 'bot-a', flowId: 'resume-flow', partIndex: 7 });
  const same = scheduler.restoreReservation({ reservationId: 'persisted-reservation-1', botId: 'bot-a', flowId: 'resume-flow', partIndex: 7 });
  assert.deepEqual(same, restored);
  let acquired = false;
  const queued = scheduler.acquire({ flowId: 'new-flow', partIndex: 0 }).then((value) => { acquired = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acquired, false);
  assert.equal(scheduler.getSnapshot().active, 1);
  assert.equal(scheduler.release(restored), true);
  const next = await queued;
  assert.equal(next.botId, 'bot-a');
  scheduler.release(next);
  scheduler.shutdown();
});

test('GlobalBotScheduler rejeita restaura��o conflitante sem sobrescrever lease ativo', async () => {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'bot-a', identity: 'durable-token' });
  const active = await scheduler.acquire({ flowId: 'first', partIndex: 0 });
  assert.throws(() => scheduler.restoreReservation({ reservationId: 'different-reservation', botId: 'bot-a', flowId: 'other', partIndex: 1 }), (error) => error && error.code === 'EBOTRESERVED');
  assert.equal(scheduler.getSnapshot().active, 1);
  assert.equal(scheduler.release(active), true);
  scheduler.shutdown();
});

test('GlobalBotScheduler aplica limite explicito de fila e rejeita excesso', async () => {
  const scheduler = new GlobalBotScheduler(() => Date.now(), 1);
  scheduler.registerBot({ id: 'a', identity: 'a' });
  const active = await scheduler.acquire({ flowId: 'active', partIndex: 0 });
  const queued = scheduler.acquire({ flowId: 'queued', partIndex: 0 });
  await assert.rejects(scheduler.acquire({ flowId: 'overflow', partIndex: 0 }), (error) => error && error.code === 'EBOTQUEUEFULL');
  assert.equal(scheduler.getSnapshot().queued, 1);
  scheduler.release(active);
  const next = await queued;
  scheduler.release(next);
  scheduler.shutdown();
});


test('GlobalBotScheduler libera capacidade da fila quando waiter limitado e cancelado', async () => {
  const scheduler = new GlobalBotScheduler(() => Date.now(), 1);
  scheduler.registerBot({ id: 'a', identity: 'a' });
  const active = await scheduler.acquire({ flowId: 'active', partIndex: 0 });
  const controller = new AbortController();
  const cancelled = scheduler.acquire({ flowId: 'cancelled', partIndex: 0, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, (error) => error && error.code === 'ECONNABORTED');
  const next = scheduler.acquire({ flowId: 'next', partIndex: 0 });
  assert.equal(scheduler.getSnapshot().queued, 1);
  scheduler.release(active);
  const reservation = await next;
  scheduler.release(reservation);
  scheduler.shutdown();
});
