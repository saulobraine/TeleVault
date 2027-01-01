'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BotPool } = require('../src/telegram/bot-pool');
const { acquireOwnerLane } = require('../src/telegram/upload-helpers');
const { TelegramStorage } = require('../src/telegram/storage');

const fakePool = {
  laneCount: 1,
  notifySuccess() {},
  notifyFlood() {},
  acquire: async () => ({ index: 0 }),
  release() {},
  sender: async () => ({ send: async () => true }),
};

function createPool() {
  return new BotPool({
    primaryPool: fakePool,
    bots: [{ id: 'bot-a', name: 'Bot A', token: '111:AAA' }],
    createBotPool: () => fakePool,
  });
}

test('reativar conta no armazenamento dispara validação antes de voltar à rotação', async () => {
  const storage = Object.create(TelegramStorage.prototype);
  const validated = [];
  storage._bots = [{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: false }];
  storage._botTokens = [];
  storage._botPool = { configureBots() {} };
  storage.validateBot = async (id) => { validated.push(id); return true; };
  storage.setBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: true }]);
  await Promise.resolve();
  assert.deepEqual(validated, ['bot-a']);
});

test('desativar conta bloqueia novas leases sem invalidar a lease em andamento', async () => {
  const pool = createPool();
  const active = await pool.acquireEntry('bot-a');
  pool.configureBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: false, disabledReason: 'Desativada manualmente' }]);
  assert.equal(pool.selectBot().id, 'primary');
  assert.equal(active.inFlight, 1);
  pool.releaseEntry(active);
  assert.equal(active.inFlight, 0);
});

test('reativar conta reutiliza a identidade e volta a permitir novas leases', async () => {
  const pool = createPool();
  pool.configureBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: false }]);
  assert.equal(pool.selectBot().id, 'primary');
  pool.configureBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: true }]);
  assert.equal(pool.selectBot().id, 'bot-a');
});

test('quando todas as contas estão limitadas, acquireEntry aguarda a primeira recuperação', async () => {
  const pool = createPool();
  const recoveryAt = Date.now() + 60;
  for (const entry of pool.entries()) entry.rateLimitedUntil = recoveryAt;
  const started = Date.now();
  const selected = await pool.acquireEntry();
  assert.ok(Date.now() - started >= 45);
  assert.equal(selected.isDisabled, false);
  pool.releaseEntry(selected);
});

test('owner limitado por FLOOD_WAIT não recebe nova lease e não é desativado', async () => {
  const pool = createPool();
  pool.reportFlood('bot-a', 920);
  await assert.rejects(pool.acquireEntry('bot-a'), (error) => error.code === 'EUPLOADOWNERUNAVAILABLE' && error.retryAfterMs > 0);
  assert.equal(pool.entries().find((entry) => entry.id === 'bot-a').isDisabled, false);
});

test('lease de owner desativado é interrompida com erro recuperável para migração', async () => {
  const pool = createPool();
  const owner = await pool.acquireEntry('bot-a');
  pool.configureBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: false }]);
  await assert.rejects(acquireOwnerLane(pool, owner), (error) => error.code === 'EUPLOADOWNERUNAVAILABLE');
  pool.releaseEntry(owner);
});

test('trocar configuração não invalida o objeto de uma lease já adquirida', async () => {
  const pool = createPool();
  const active = await pool.acquireEntry('bot-a');
  pool.configureBots([{ id: 'bot-a', name: 'Bot A atualizado', token: '111:AAA', enabled: true }]);
  assert.equal(active.name, 'Bot A atualizado');
  assert.equal(active.inFlight, 1);
  pool.releaseEntry(active);
  assert.equal(active.inFlight, 0);
});

test('owner desativado rejeita nova lease imediatamente mesmo com lease antiga em voo', async () => {
  const pool = createPool();
  const active = await pool.acquireEntry('bot-a');
  pool.configureBots([{ id: 'bot-a', name: 'Bot A', token: '111:AAA', enabled: false }]);
  const started = Date.now();
  await assert.rejects(pool.acquireEntry('bot-a', undefined, 1), (error) => error.code === 'EUPLOADOWNERUNAVAILABLE');
  assert.ok(Date.now() - started < 50);
  assert.equal(active.inFlight, 1);
  pool.releaseEntry(active);
});

test('snapshot de saúde do pool expõe estado saudável, limitado e desativado sem segredos', () => {
  const pool = createPool();
  let [status] = pool.getStatusSnapshot();
  assert.equal(status.id, 'bot-a');
  assert.equal(status.healthStatus, 'healthy');
  assert.equal(status.inFlight, 0);
  assert.equal(Object.hasOwn(status, 'token'), false);

  pool.reportFlood('bot-a', 12);
  [status] = pool.getStatusSnapshot();
  assert.equal(status.healthStatus, 'limited');
  assert.ok(status.rateLimitedUntil > Date.now());

  pool.disableBot('bot-a', 'AUTH_KEY_INVALID');
  [status] = pool.getStatusSnapshot();
  assert.equal(status.healthStatus, 'disabled');
  assert.equal(status.disabledReason, 'AUTH_KEY_INVALID');
});

test('soak de 50 ciclos de falha, migração e reativação não vaza leases nem reutiliza owner desativado', async () => {
  const pool = createPool();
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const current = await pool.acquireEntry('bot-a');
    assert.equal(current.id, 'bot-a');
    pool.releaseEntry(current);

    pool.disableBot('bot-a', `falha simulada ${cycle}`);
    const replacement = await pool.acquireReplacementEntry('bot-a');
    assert.notEqual(replacement.id, 'bot-a');
    pool.releaseEntry(replacement);

    pool.enableBot('bot-a');
    const recovered = await pool.acquireEntry('bot-a');
    assert.equal(recovered.id, 'bot-a');
    pool.releaseEntry(recovered);
  }
  const [status] = pool.getStatusSnapshot();
  assert.equal(status.healthStatus, 'healthy');
  assert.equal(status.inFlight, 0);
});

test('desativação durante espera de capacidade libera imediatamente o worker que aguardava lease', async () => {
  const pool = createPool();
  const active = await pool.acquireEntry('bot-a', undefined, 1);
  const waiting = pool.acquireEntry('bot-a', undefined, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  pool.disableBot('bot-a', 'desativação manual');
  await assert.rejects(waiting, (error) => error?.code === 'EUPLOADOWNERUNAVAILABLE');
  pool.releaseEntry(active);
  const [status] = pool.getStatusSnapshot();
  assert.equal(status.inFlight, 0);
  assert.equal(status.healthStatus, 'disabled');
});
