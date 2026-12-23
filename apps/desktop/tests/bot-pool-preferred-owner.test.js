'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BotPool } = require('../src/telegram/bot-pool');

function makePool(sessionManager) {
  const primaryPool = { laneCount: 2 };
  return new BotPool({
    primaryPool,
    primaryClient: { id: 'primary-client' },
    bots: [{ id: 'bot-1', name: 'Bot 1', token: 'token-1' }],
    sessionManager: {
      isBotDisabled: sessionManager.isBotDisabled ?? (() => false),
      disableBot: sessionManager.disableBot ?? (() => {}),
      getOrCreateSession: sessionManager.getOrCreateSession,
    },
  });
}

test('BotPool reacquires the persisted preferred owner instead of rotating', async () => {
  const botMediaPool = { laneCount: 3 };
  const botClient = { id: 'bot-client' };
  const pool = makePool({
    async getOrCreateSession() {
      return { pool: botMediaPool, client: botClient };
    },
  });

  const entry = await pool.acquireEntry('bot-1');
  assert.equal(entry.id, 'bot-1');
  assert.equal(entry.client, botClient);
  assert.equal(entry.pool, botMediaPool);
  pool.releaseEntry(entry);
});

test('BotPool fails closed when the persisted owner is missing or disabled', async () => {
  const pool = makePool({
    async getOrCreateSession() {
      return { pool: { laneCount: 1 }, client: {} };
    },
  });

  await assert.rejects(
    pool.acquireEntry('removed-bot'),
    (error) => error.code === 'EUPLOADOWNERUNAVAILABLE',
  );
  pool.disableBot('bot-1', 'explicit permission rejection');
  await assert.rejects(
    pool.acquireEntry('bot-1'),
    (error) => error.code === 'EUPLOADOWNERUNAVAILABLE',
  );
  assert.equal(pool.primaryEntry().inFlight, 0, 'owner mismatch must not silently fall back to primary');
});

test('BotPool does not fall back to primary when a persisted bot session cannot be restored', async () => {
  const pool = makePool({
    async getOrCreateSession() {
      throw new Error('session revoked');
    },
  });

  await assert.rejects(pool.acquireEntry('bot-1'), /session revoked/);
  assert.equal(pool.primaryEntry().inFlight, 0);
  assert.equal(pool.entries().find((entry) => entry.id === 'bot-1').isDisabled, true);
});
