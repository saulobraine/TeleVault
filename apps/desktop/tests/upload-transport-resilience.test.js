'use strict';
// Regressao: uploads nao podem travar em esperas pre-envio sem timeout/cancelamento
// nem retentar para sempre um sender MTProto morto. Cobre cancelamento de pausa,
// cancelamento de lane/acquire, heartbeat de progresso, retry da MESMA parte no
// timeout (SaveFilePart e idempotente), teto de timeouts e invalidacao de sender.

const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');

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
  return { isCancelled: check, cancel, timer: delayMs };
}

function makeStorage(logs = []) {
  return new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: (...args) => logs.push(args.join(' ')),
  });
}

function makePrimaryLease() {
  const bot = { id: 'primary', name: 'Principal', isPrimary: true, pool: { isConnected: () => true } };
  return { bot, lane: { index: 0 } };
}

test('_uploadParts: cancelamento durante waitIfPaused publica state.error e preserva checkpoint', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-a1-'));
  const filePath = path.join(dir, 'a1.bin');
  fs.writeFileSync(filePath, Buffer.alloc(64, 7));
  const storage = makeStorage();
  let finishCalls = 0;
  let flushCalls = 0;
  storage._partCheckpointStore = {
    shouldTrack: () => true,
    prepareResume: async () => new Set(),
    createTracker: () => ({
      markCompleted: async () => {},
      flush: async () => { flushCalls++; },
      finish: async () => { finishCalls++; },
    }),
    remove: async () => {},
  };
  storage._botPool = {
    laneCount: 1,
    acquire: async () => makePrimaryLease(),
    senderFor: async () => ({ send: async () => true }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  const { isCancelled } = makeCancellation(15);
  try {
    await assert.rejects(
      storage._uploadParts(filePath, 64, 'a1.bin', undefined, null, isCancelled, () => new Promise(() => {})),
      (error) => error.code === 'ECONNABORTED',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(finishCalls, 0, 'cancelamento nao pode remover checkpoint (tracker.finish)');
  assert.equal(flushCalls, 1, 'checkpoint deve ser preservado via flush');
});

test('BotPool.release devolve lane ao pool antigo mesmo apos recoverAfterTimeout trocar entry.pool', async () => {
  const { BotPool } = require('../src/telegram/bot-pool');
  const makePool = (label) => {
    const lanes = [{ index: 0, inFlight: 0 }];
    let inFlight = 0;
    const releases = [];
    return {
      label,
      laneCount: 1,
      notifySuccess() {},
      notifyFlood() {},
      async acquire() {
        inFlight += 1;
        lanes[0].inFlight += 1;
        return lanes[0];
      },
      release(lane) {
        releases.push(lane.index);
        inFlight = Math.max(0, inFlight - 1);
        lanes[0].inFlight = Math.max(0, lanes[0].inFlight - 1);
      },
      async sender() { return { isConnected: () => true, send: async () => true }; },
      isConnected() { return true; },
      async invalidateSender() {},
      stats() { return { totalInFlight: lanes.reduce((sum, lane) => sum + lane.inFlight, 0), releases: [...releases] }; },
    };
  };
  const oldPool = makePool('old');
  const newPool = makePool('new');
  let created = 0;
  const sessionManager = {
    isBotDisabled: () => false,
    disableBot() {},
    async invalidateSession() {},
    async getOrCreateSession() {
      created++;
      return { client: { tag: created }, pool: created === 1 ? oldPool : newPool };
    },
  };
  const pool = new BotPool({
    primaryPool: makePool('primary'),
    primaryClient: {},
    sessionManager,
    bots: [{ id: 'bot-1', name: 'Bot', token: '111:AAA' }],
    log: () => {},
  });
  const entry = await pool.acquireEntry('bot-1');
  pool.releaseEntry(entry);
  assert.equal(entry.pool, oldPool);
  const leaseB = await pool.acquire();
  assert.equal(leaseB.bot, entry);
  assert.equal(oldPool.stats().totalInFlight, 1);
  await pool.recoverAfterTimeout(entry);
  assert.equal(entry.pool, newPool, 'recoverAfterTimeout deve trocar o pool do entry');
  pool.release(leaseB);
  assert.equal(oldPool.stats().totalInFlight, 0, 'release do lease antigo deve zerar o pool antigo');
  assert.equal(newPool.stats().totalInFlight, 0, 'release nao pode mexer no pool novo');
  assert.deepEqual(newPool.stats().releases, [], 'pool novo nao recebe release de lease antigo');
});

test('MediaDcConnectionPool.invalidateSender descarta resolucao antiga e devolve apenas sender valido', async () => {
  let resolveFirst;
  let calls = 0;
  const senderA = { isConnected: () => true, send: async () => true, disconnect: async () => {} };
  const senderB = { isConnected: () => true, send: async () => true };
  const client = {
    getSender: () => {
      calls++;
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(senderB);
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
    resolveTimeoutMs: 500,
    log: () => {},
  });
  const pendingFirst = pool.sender();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await pool.invalidateSender();
  const second = await pool.sender();
  assert.equal(second, senderB);
  resolveFirst(senderA);
  const first = await pendingFirst;
  assert.equal(first, senderB, 'resolucao antiga nao pode sobrescrever nem retornar sender descartado');
  assert.equal(await pool.sender(), senderB);
  assert.equal(pool.isConnected(), true);
});

test('_sendPartWithRetry cancela espera em waitIfPaused com ECONNABORTED sem adquirir lane', async () => {
  const storage = makeStorage();
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 2000 };
  let acquireCalls = 0;
  let releaseCalls = 0;
  storage._botPool = {
    acquire: async () => { acquireCalls++; return makePrimaryLease(); },
    senderFor: async () => ({ send: async () => true }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { releaseCalls++; },
  };
  const { isCancelled } = makeCancellation(15);
  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 100 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state, isCancelled, () => new Promise(() => {})),
    (error) => error.code === 'ECONNABORTED',
  );
  assert.equal(acquireCalls, 0);
  assert.equal(releaseCalls, 0);
});

test('_sendPartWithRetry cancela durante espera de lane sem vazar lease', async () => {
  const storage = makeStorage();
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 2000 };
  let acquireCalls = 0;
  let releaseCalls = 0;
  storage._botPool = {
    acquire: async () => { acquireCalls++; return new Promise(() => {}); },
    senderFor: async () => ({ send: async () => true }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { releaseCalls++; },
  };
  const { isCancelled } = makeCancellation(15);
  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state, isCancelled),
    (error) => error.code === 'ECONNABORTED',
  );
  assert.equal(acquireCalls, 1);
  assert.equal(releaseCalls, 0);
});

test('_sendPartWithRetry retenta a mesma parte no timeout e chama recuperacao de transporte', async () => {
  const storage = makeStorage();
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 20 };
  const sentRequests = [];
  let attempts = 0;
  let recoverCalls = 0;
  let released = 0;
  const lease = makePrimaryLease();
  storage._botPool = {
    acquire: async () => lease,
    senderFor: async () => ({
      send: async (req) => {
        sentRequests.push(req);
        attempts++;
        if (attempts === 1) return new Promise(() => {});
        return true;
      },
    }),
    recoverAfterTimeout: async () => { recoverCalls++; },
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  const req = { filePart: 0, fileTotalParts: 2 };
  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 100 };
  await storage._sendPartWithRetry(req, state);
  assert.equal(attempts, 2);
  assert.equal(sentRequests.length, 2);
  assert.equal(sentRequests[0], req, 'retry must resend the SAME part request');
  assert.equal(sentRequests[1], req);
  assert.equal(recoverCalls, 1, 'timeout must invalidate/reconnect the transport before retry');
  assert.equal(state.retries, 1);
  assert.equal(state.error, null);
  assert.equal(released, 2, 'each attempt releases its lease exactly once');
});

test('_sendPartWithRetry esgota teto de 8 timeouts de parte e publica state.error', async () => {
  const storage = makeStorage();
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 20 };
  let attempts = 0;
  let recoverCalls = 0;
  let released = 0;
  const timeoutError = Object.assign(new Error('ETIMEDOUT: part'), {
    code: 'ETIMEDOUT',
    isPartTimeout: true,
  });
  storage._botPool = {
    acquire: async () => makePrimaryLease(),
    senderFor: async () => ({ send: async () => { attempts++; throw timeoutError; } }),
    recoverAfterTimeout: async () => { recoverCalls++; },
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 100 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    (error) => error.code === 'ETIMEDOUT' && error.isPartTimeout === true,
  );
  assert.equal(attempts, 8);
  assert.equal(recoverCalls, 7);
  assert.equal(state.retries, 7);
  assert.equal(state.error, timeoutError);
  assert.equal(released, 8);
});

test('_sendPartWithRetry emite heartbeat de progresso durante espera sem avancar bytes e para ao concluir', async () => {
  const storage = makeStorage();
  storage._progressHeartbeatMs = 10;
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 2000 };
  let sent = false;
  const lease = makePrimaryLease();
  storage._botPool = {
    acquire: async () => lease,
    senderFor: async () => ({ send: async () => { sent = true; return true; } }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  let firstWait = true;
  const waitIfPaused = async () => {
    if (!firstWait) return;
    firstWait = false;
    await new Promise((resolve) => setTimeout(resolve, 45));
  };
  const progress = [];
  const onProgress = (fraction) => progress.push({ fraction, sent });
  const state = { uploaded: 100, next: 0, error: null, floods: 0, floodMs: 0, retries: 0, totalBytes: 400 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state, undefined, waitIfPaused, undefined, onProgress);
  assert.equal(sent, true);
  assert.ok(progress.some((entry) => entry.sent === false && entry.fraction === 0.25), 'heartbeat must emit current fraction during pre-send wait');
  assert.equal(state.uploaded, 100, 'heartbeat must never advance uploaded bytes');
  const countAtEnd = progress.length;
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(progress.length, countAtEnd, 'heartbeat must stop after the part completes');
});

test('MediaDcConnectionPool.invalidateSender descarta sender conectado e resolve um novo no proximo uso', async () => {
  let getSenderCalls = 0;
  let disconnects = 0;
  const senderA = { isConnected: () => true, send: async () => true, disconnect: async () => { disconnects++; } };
  const senderB = { isConnected: () => true, send: async () => true };
  const client = {
    getSender: async () => {
      getSenderCalls++;
      return getSenderCalls === 1 ? senderA : senderB;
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
    log: () => {},
  });
  const first = await pool.sender();
  assert.equal(first, senderA);
  assert.equal(pool.isConnected(), true);
  await pool.invalidateSender();
  assert.equal(pool.isConnected(), false);
  const second = await pool.sender();
  assert.equal(second, senderB);
  assert.equal(getSenderCalls, 2);
  assert.equal(disconnects, 1);
});

test('MediaDcConnectionPool.acquire cancela espera do gate e devolve lane ao pool', async () => {
  const sender = { isConnected: () => true, send: async () => true };
  const pool = new MediaDcConnectionPool({
    client: { getSender: async () => sender },
    dcId: 1,
    mainDcId: 1,
    lanes: 1,
    minIntervalMs: 400,
    startIntervalMs: 400,
    maxIntervalMs: 400,
    floodIntervalMs: 400,
    jitterMs: 0,
    log: () => {},
  });
  const held = await pool.acquire(10);
  assert.equal(pool.stats().totalInFlight, 1);
  const { isCancelled } = makeCancellation(20);
  await assert.rejects(pool.acquire(10, isCancelled), (error) => error.code === 'ECONNABORTED');
  assert.equal(pool.stats().totalInFlight, 1, 'canceled acquire must not leak lane count');
  assert.equal(pool.stats().lanes[0].inFlight, 1);
  pool.release(held);
  assert.equal(pool.stats().totalInFlight, 0);
});
