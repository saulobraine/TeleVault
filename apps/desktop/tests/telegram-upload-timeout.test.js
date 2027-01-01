'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');

test('_sendPartWithRetry retenta a mesma parte no timeout com recuperacao de transporte', async () => {
  const logs = [];
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: (...args) => logs.push(args.join(' ')),
  });
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 20 };

  let attempts = 0;
  let released = 0;
  let recoverCalls = 0;
  let resolveLate;
  const fakePool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({
      send: async () => {
        attempts++;
        if (attempts === 1) return new Promise((resolve) => { resolveLate = resolve; });
        return true;
      },
    }),
    recoverAfterTimeout: async () => { recoverCalls++; },
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  storage._botPool = fakePool;

  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 100 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);
  resolveLate(true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(attempts, 2);
  assert.equal(recoverCalls, 1);
  assert.equal(state.retries, 1);
  assert.equal(released, 2);
  assert.equal(state.error, null);
  assert.ok(logs.some((line) => line.includes('decisao=retry-recover')));
  assert.ok(logs.some((line) => line.includes('[upload:rpc]') && line.includes('event=pending') && line.includes('pendingRpcCount=1')), 'slow in-flight RPC and per-transport pending count must be observable before timeout');
  assert.ok(logs.some((line) => line.includes('[upload:rpc]') && line.includes('event=timeout') && line.includes('pendingRpcCount=1')), 'local timeout must be logged separately while the underlying RPC remains pending');
  assert.ok(logs.some((line) => line.includes('[upload:rpc]') && line.includes('event=settled-after-timeout') && line.includes('owner=primary') && line.includes('lane=0') && line.includes('pendingRpcCount=0')), 'late underlying RPC settlement must retain original owner/lane and drain the pending counter');
});

test('_sendPartWithRetry impede novo RPC de worker que aguardava lane quando o teto de timeouts publica state.error', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 30 };

  let attempts = 0;
  let acquireCalls = 0;
  let resolveQueuedAcquire;
  let releaseCalls = 0;
  const queuedAcquire = new Promise((resolve) => { resolveQueuedAcquire = resolve; });
  const firstLease = { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } };
  const queuedLease = { bot: firstLease.bot, lane: { index: 1 } };
  const timeoutError = Object.assign(new Error('ETIMEDOUT: part'), { code: 'ETIMEDOUT', isPartTimeout: true });
  storage._botPool = {
    acquire: async () => {
      acquireCalls++;
      // The queued worker (2nd acquire) blocks until the first worker publishes state.error.
      if (acquireCalls === 2) {
        await queuedAcquire;
        return queuedLease;
      }
      return firstLease;
    },
    senderFor: async () => ({ send: async () => { attempts++; throw timeoutError; } }),
    recoverAfterTimeout: async () => {},
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { releaseCalls++; },
  };

  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0 };
  const timedOut = storage._sendPartWithRetry({ filePart: 0 }, state);
  const queued = storage._sendPartWithRetry({ filePart: 1 }, state);
  await assert.rejects(timedOut, (error) => error.code === 'ETIMEDOUT');
  assert.equal(state.error?.code, 'ETIMEDOUT', 'timeout ceiling publishes fatal state before lane release');
  resolveQueuedAcquire();
  await assert.rejects(queued, (error) => error.code === 'ETIMEDOUT');

  assert.equal(attempts, 8, 'queued worker must not start its RPC after fatal timeout state');
  assert.equal(releaseCalls, 9, '8 attempts of first worker + queued lease released once');
});

test('_tryParallelUpload nao aciona fallback de conexao unica apos timeout MTProto ambiguo', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage._uploadParts = async () => {
    throw Object.assign(new Error('timeout ambiguo'), { code: 'ETIMEDOUT', isPartTimeout: true });
  };

  await assert.rejects(
    storage._tryParallelUpload('file.bin', 20 * 1024 * 1024, 'file.bin'),
    (error) => error.code === 'ETIMEDOUT' && error.isPartTimeout === true,
  );
});

test('_sendPartWithRetry nunca segura lease do MediaDcConnectionPool ao pausar (zero deadlock com lanes=2)', async () => {
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: () => {},
  });

  const fakeClient = {
    isUserAuthorized: async () => true,
    getSender: async () => ({
      send: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return true;
      },
    }),
  };

  const mediaPool = new MediaDcConnectionPool({
    client: fakeClient,
    dcId: 1,
    mainDcId: 1,
    lanes: 2,
    minIntervalMs: 0,
    startIntervalMs: 0,
    maxIntervalMs: 10,
    jitterMs: 0,
    log: () => {},
  });
  storage._mediaPool = mediaPool;

  // Calls 0 and 1 pass pre-acquire waitIfPaused, then pause if a 2nd waitIfPaused is called mid-lease
  let unpauseAll = null;
  const pauseGate = new Promise((resolve) => { unpauseAll = resolve; });
  const makePausedWaiter = () => {
    let checks = 0;
    return async () => {
      checks++;
      if (checks >= 2) await pauseGate;
    };
  };

  const state = { floods: 0, floodMs: 0, retries: 0 };
  const paused0 = storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 4 }, state, undefined, makePausedWaiter());
  const paused1 = storage._sendPartWithRetry({ filePart: 1, fileTotalParts: 4 }, state, undefined, makePausedWaiter());
  await new Promise((r) => setTimeout(r, 15));
  const active2 = storage._sendPartWithRetry({ filePart: 2, fileTotalParts: 4 }, state);
  const active3 = storage._sendPartWithRetry({ filePart: 3, fileTotalParts: 4 }, state);

  await Promise.race([
    Promise.all([active2, active3]),
    new Promise((_r, reject) => setTimeout(() => reject(new Error('Deadlock: active uploads blocked waiting for lanes')), 600)),
  ]);

  unpauseAll();
  await Promise.all([paused0, paused1]);
});
