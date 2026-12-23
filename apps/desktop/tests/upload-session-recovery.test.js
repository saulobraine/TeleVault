'use strict';
// Regressao: senders/sessoes MTProto mortos nao podem ficar cacheados para sempre.
// Cobre invalidateSender/invalidateSession, recoverAfterTimeout do BotPool,
// timeout de criacao/resolucao de sessao e cancelamento de resolvePeerForBot.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('telegram');

const { BotSessionManager } = require('../src/telegram/bot-sessions');
const { BotPool } = require('../src/telegram/bot-pool');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { DEFAULT_TUNING } = require('../src/tuning');

function makeCancellation(delayMs) {
  let cancelled = false;
  const listeners = new Set();
  const check = () => cancelled;
  check.onCancel = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    for (const listener of [...listeners]) listener();
  };
  if (delayMs === 0) cancel();
  else setTimeout(cancel, delayMs);
  return { isCancelled: check, cancel };
}

function makeFakePool() {
  return {
    laneCount: 1,
    notifySuccess() {},
    notifyFlood() {},
    acquire: async () => ({ index: 0 }),
    release() {},
    sender: async () => ({ send: async () => true }),
    invalidateSender: async () => {},
  };
}

test('BotSessionManager.invalidateSession desconecta a sessao em cache e a proxima chamada recria', async () => {
  const disconnected = [];
  let created = 0;
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => DEFAULT_TUNING,
    log: () => {},
    createSession: async (token) => {
      created++;
      const n = created;
      return {
        client: { disconnect: async () => { disconnected.push(`${token}#${n}`); } },
        pool: { marker: n },
      };
    },
  });
  const bot = { id: 'bot-1', name: 'Bot', token: '111:AAA' };
  const first = await manager.getOrCreateSession(bot);
  const cached = await manager.getOrCreateSession(bot);
  assert.equal(cached, first);
  assert.equal(created, 1);

  await manager.invalidateSession('111:AAA');
  assert.deepEqual(disconnected, ['111:AAA#1']);
  const second = await manager.getOrCreateSession(bot);
  assert.notEqual(second, first);
  assert.equal(second.pool.marker, 2);
  assert.equal(created, 2);
  await manager.invalidateSession('missing:token');
});

test('BotSessionManager.getOrCreateSession cancela criacao pendente com ECONNABORTED e limpa cache', async () => {
  let created = 0;
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => DEFAULT_TUNING,
    log: () => {},
    createSession: async () => {
      created++;
      if (created === 1) return new Promise(() => {});
      return { client: { disconnect: async () => {} }, pool: { marker: created } };
    },
  });
  const bot = { id: 'bot-1', name: 'Bot', token: '111:AAA' };
  const { isCancelled } = makeCancellation(15);
  await assert.rejects(manager.getOrCreateSession(bot, isCancelled), (error) => error.code === 'ECONNABORTED');
  const second = await manager.getOrCreateSession(bot);
  assert.equal(created, 2);
  assert.equal(second.pool.marker, 2);
});

test('BotSessionManager.getOrCreateSession limita criacao pendente com timeout e libera cache', async () => {
  let created = 0;
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => DEFAULT_TUNING,
    log: () => {},
    createSession: async () => {
      created++;
      if (created === 1) return new Promise(() => {});
      return { client: { disconnect: async () => {} }, pool: { marker: created } };
    },
  });
  const bot = { id: 'bot-1', name: 'Bot', token: '111:AAA' };
  await assert.rejects(
    manager.getOrCreateSession(bot, undefined, 25),
    (error) => error.code === 'ETIMEDOUT' && error.isTransportTimeout === true,
  );
  const second = await manager.getOrCreateSession(bot, undefined, 1000);
  assert.equal(created, 2);
  assert.equal(second.pool.marker, 2);
});

test('BotSessionManager.resolvePeerForBot cancela busca pendente de entidade com ECONNABORTED', async () => {
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => DEFAULT_TUNING,
    log: () => {},
  });
  const session = {
    client: { getInputEntity: async () => new Promise(() => {}) },
    peerCache: new Map(),
    pool: {},
  };
  const peer = new Api.InputPeerChannel({ channelId: 555000, accessHash: BigInt(1) });
  const { isCancelled } = makeCancellation(15);
  await assert.rejects(
    manager.resolvePeerForBot(session, peer, isCancelled, 2000),
    (error) => error.code === 'ECONNABORTED',
  );
});

test('BotPool.recoverAfterTimeout invalida sender do principal e recria sessao/pool do bot', async () => {
  const disconnected = [];
  let created = 0;
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => DEFAULT_TUNING,
    log: () => {},
    createSession: async (token) => {
      created++;
      const n = created;
      return {
        client: {
          token,
          created: n,
          disconnect: async () => { disconnected.push(`${token}#${n}`); },
        },
        pool: { marker: n },
      };
    },
  });
  let primaryInvalidations = 0;
  const primaryPool = {
    ...makeFakePool(),
    invalidateSender: async () => { primaryInvalidations++; },
  };
  const pool = new BotPool({
    primaryPool,
    primaryClient: {},
    sessionManager: manager,
    bots: [{ id: 'bot-1', name: 'Bot', token: '111:AAA' }],
    log: () => {},
  });

  const entry = await pool.acquireEntry('bot-1');
  const firstPool = entry.pool;
  assert.notEqual(firstPool, primaryPool);
  await pool.recoverAfterTimeout(entry);
  assert.notEqual(entry.pool, firstPool, 'bot entry must point to the freshly created pool');
  assert.equal(created, 2);
  assert.deepEqual(disconnected, ['111:AAA#1']);

  await pool.recoverAfterTimeout(pool.primaryEntry());
  assert.equal(primaryInvalidations, 1);
});

test('BotPool.recoverAfterTimeout e single-flight e recupera uma unica vez para 3 workers em timeout', async () => {
  const { TelegramStorage } = require('../src/telegram');
  let recoveries = 0;
  let sendCalls = 0;
  const sender = {
    isConnected: () => true,
    send: async () => {
      sendCalls++;
      if (sendCalls <= 3) return new Promise(() => {});
      return true;
    },
  };
  const primaryPool = {
    ...makeFakePool(),
    sender: async () => sender,
    isConnected: () => true,
    invalidateSender: async () => {
      recoveries++;
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
  const pool = new BotPool({ primaryPool, primaryClient: {}, log: () => {} });
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'hash', log: () => {} });
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 20 };
  storage._botPool = pool;
  const states = [0, 1, 2].map(() => ({ uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 100 }));
  const reqs = [0, 1, 2].map((filePart) => ({ filePart, fileTotalParts: 3 }));
  await Promise.all(reqs.map((req, index) => storage._sendPartWithRetry(req, states[index])));
  assert.equal(recoveries, 1, '3 timeouts simultaneos devem disparar apenas 1 recuperacao');
  assert.equal(sendCalls, 6, 'cada worker reenvia a mesma parte apos a recuperacao');
  for (const state of states) {
    assert.equal(state.retries, 1);
    assert.equal(state.error, null);
  }
});

test('MediaDcConnectionPool.invalidateSender limita reconnect pendente com timeout', { timeout: 2000 }, async () => {
  let reconnectCalls = 0;
  const pool = new MediaDcConnectionPool({
    client: { getSender: async () => ({ isConnected: () => true, send: async () => true }) },
    dcId: 1,
    mainDcId: 1,
    lanes: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 10,
    jitterMs: 0,
    reconnect: () => {
      reconnectCalls++;
      return new Promise(() => {});
    },
    log: () => {},
  });
  const started = Date.now();
  await pool.invalidateSender(undefined, 25);
  assert.equal(reconnectCalls, 1);
  assert.ok(Date.now() - started < 1500, 'reconnect pendente nao pode travar invalidateSender');
});

test('MediaDcConnectionPool.sender limita getSender pendente e permete nova resolucao apos timeout', async () => {
  let getSenderCalls = 0;
  const senderB = { isConnected: () => true, send: async () => true };
  const client = {
    getSender: async () => {
      getSenderCalls++;
      if (getSenderCalls === 1) return new Promise(() => {});
      return senderB;
    },
  };
  const pool = new MediaDcConnectionPool({
    client,
    dcId: 1,
    mainDcId: 1,
    lanes: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 10,
    jitterMs: 0,
    resolveTimeoutMs: 25,
    log: () => {},
  });
  await assert.rejects(
    pool.sender(),
    (error) => error.code === 'ETIMEDOUT' && error.isTransportTimeout === true,
  );
  await pool.invalidateSender();
  const sender = await pool.sender();
  assert.equal(sender, senderB);
  assert.equal(getSenderCalls, 2);
});
