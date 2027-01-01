'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { ConnectivityMonitor } = require('../src/network/connectivity-monitor');
const { instrumentRpc, getRpcHealth } = require('../src/telegram/rpc-logger');
const { FileLogger } = require('../src/main/file-logger');
const { UPLOAD_MAX_INTERVAL_MS, UPLOAD_FLOOD_INTERVAL_MS } = require('../src/telegram/protocol');

test('ChunkRateLimiter prioritizes high lane with 4:1 anti-starvation ratio', async () => {
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 1,
    minIntervalMs: 0,
    startIntervalMs: 0,
    now: () => 0,
    sleep: async () => {},
  });
  const order = [];
  await limiter.enter();

  const waitNormal1 = limiter.enter(undefined, undefined, 'normal').then(() => { order.push('N1'); limiter.leave(); });
  const waitHigh1 = limiter.enter(undefined, undefined, 'high').then(() => { order.push('H1'); limiter.leave(); });
  const waitHigh2 = limiter.enter(undefined, undefined, 'high').then(() => { order.push('H2'); limiter.leave(); });
  const waitHigh3 = limiter.enter(undefined, undefined, 'high').then(() => { order.push('H3'); limiter.leave(); });
  const waitHigh4 = limiter.enter(undefined, undefined, 'high').then(() => { order.push('H4'); limiter.leave(); });
  const waitHigh5 = limiter.enter(undefined, undefined, 'high').then(() => { order.push('H5'); limiter.leave(); });

  assert.equal(limiter.stats().highWaiters, 5);
  assert.equal(limiter.stats().normalWaiters, 1);

  limiter.leave();
  await Promise.all([waitNormal1, waitHigh1, waitHigh2, waitHigh3, waitHigh4, waitHigh5]);

  assert.deepEqual(order, ['H1', 'H2', 'H3', 'H4', 'N1', 'H5']);
});

test('ChunkRateLimiter does not reset recoverySuccesses or re-multiply interval on cascading flood', () => {
  let now = 1000;
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 2,
    minIntervalMs: 170,
    startIntervalMs: 250,
    floodIntervalMs: UPLOAD_FLOOD_INTERVAL_MS,
    maxIntervalMs: UPLOAD_MAX_INTERVAL_MS,
    increaseFactor: 1.5,
    cooldownMs: 10_000,
    floodMarginMs: 2_000,
    recoverySuccesses: 24,
    now: () => now,
  });

  limiter.notifyFlood(2);
  const firstInterval = limiter.currentIntervalMs;
  assert.ok(firstInterval >= 500, `expected flood floor >= 500, got ${firstInterval}`);
  limiter.notifySuccess();
  limiter.notifySuccess();
  assert.equal(limiter.stats().recoverySuccesses, 2);

  // Cascading flood from a concurrent part inside the penalty window.
  now += 500;
  limiter.notifyFlood(2);
  assert.equal(limiter.currentIntervalMs, firstInterval, 'interval must not re-multiply inside penalty window');
  assert.equal(limiter.stats().recoverySuccesses, 2, 'recoverySuccesses must not reset on cascading flood');
});

test('ConnectivityMonitor suppresses probe failure when recent MTProto RPC succeeded', async () => {
  const logs = [];
  const monitor = new ConnectivityMonitor({
    probe: async () => ({ google: false, cloudflare: false }),
    hasRecentTransportActivity: () => true,
    failureThreshold: 1,
    log: (line) => logs.push(line),
  });
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'online');
  assert.equal(monitor.isAvailable, true);
  assert.ok(logs.some((line) => line.includes('probe_suppressed_by_active_mtproto')));
  monitor.stop();
});

test('instrumentRpc records health and summarizes healthy RPCs when slowThresholdMs is set', async () => {
  let now = 1000;
  const logs = [];
  const client = {
    async invoke(req) {
      now += req.delayMs;
      if (req.fail) throw Object.assign(new Error('BOOM'), { code: 500, errorMessage: 'BOOM' });
      return true;
    },
  };
  instrumentRpc(client, (line) => logs.push(line), () => now, { slowThresholdMs: 1000, summaryIntervalMs: 5000 });

  await client.invoke({ className: 'upload.SaveFilePart', delayMs: 200 });
  assert.equal(logs.length, 0, 'fast RPC should be buffered into summary');
  assert.equal(getRpcHealth(client).lastRpcOkAt, 1200);
  assert.equal(getRpcHealth(client).lastRpcLatencyMs, 200);

  await client.invoke({ className: 'upload.SaveFilePart', delayMs: 1500 });
  assert.equal(logs.length, 1, 'slow RPC must log immediately');
  assert.match(logs[0], /1500ms ok/);

  now += 5000;
  await client.invoke({ className: 'upload.SaveFilePart', delayMs: 100 });
  assert.equal(logs.length, 2, 'summary should flush after summaryIntervalMs');
  assert.match(logs[1], /^RPC summary ok=2 avg=150ms max=200ms/);
});

test('FileLogger rotates by size with sequential suffix and caps archived diagnostic files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-logger-rotate-'));
  try {
    const logger = new FileLogger({
      logDir: dir,
      prefix: 'main',
      maxFileBytes: 1024,
      maxDiagnosticFiles: 3,
      now: () => new Date(2026, 11, 28, 10, 0, 0),
    });
    const firstFile = logger.file;
    const payload = 'x'.repeat(400);
    logger.log(payload);
    logger.log(payload);
    logger.log(payload);
    logger.flush();
    assert.notEqual(logger.file, firstFile, 'file should rotate once size exceeds maxFileBytes');
    assert.match(logger.file, /main-2026-12-28\.1\.log$/);

    // Plant 5 diagnostic files and prune down to maxDiagnosticFiles=3.
    const baseTime = new Date(2026, 11, 28, 9, 0, 0).getTime();
    for (let i = 1; i <= 5; i += 1) {
      const f = path.join(dir, `startup-lock-${i}.log`);
      fs.writeFileSync(f, `diag-${i}\n`);
      const t = new Date(baseTime + i * 1000);
      fs.utimesSync(f, t, t);
    }
    logger.prune();
    const remaining = fs.readdirSync(dir).filter((name) => name.startsWith('startup-lock-')).sort();
    assert.deepEqual(remaining, ['startup-lock-3.log', 'startup-lock-4.log', 'startup-lock-5.log']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runBackupNow revalidates vault epoch/masterKey after backupIndex and findLatestIndex before mutating state', async () => {
  const { runBackupNow } = require('../src/engine/engine-ops');

  // Case A: vault epoch changes during backupIndex -> must not verify or saveConfig/writeBase.
  let savedCount = 0;
  let baseWrites = 0;
  let verifyCalls = 0;
  const engineA = {
    dataDir: os.tmpdir(),
    _backupTimer: null,
    _backupQueuePromise: null,
    _backupDirty: false,
    _backingUp: false,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 1),
    config: { lastBackupMsgId: 10 },
    saveConfig: () => { savedCount += 1; },
    index: { toJSON: () => ({ rev: 1, files: {} }), revision: () => 1 },
    syncCoordinator: { writeBase: () => { baseWrites += 1; }, applyRemote: () => {} },
    _syncBeforeBackup: async () => true,
    tg: {
      peer: { channelId: 1n },
      backupIndex: async () => { engineA._vaultEpoch = 2; return 11; },
      findLatestIndex: async () => { verifyCalls += 1; return { same: true }; },
    },
    log: () => {},
  };
  await runBackupNow(engineA);
  assert.equal(engineA.config.lastBackupMsgId, 10, 'must not advance lastBackupMsgId after epoch change in backupIndex');
  assert.equal(savedCount, 0);
  assert.equal(baseWrites, 0);
  assert.equal(verifyCalls, 0);

  // Case B: masterKey changes during findLatestIndex -> must not saveConfig/writeBase.
  const engineB = {
    ...engineA,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 2),
    config: { lastBackupMsgId: 10 },
    tg: {
      peer: { channelId: 1n },
      backupIndex: async () => 12,
      findLatestIndex: async () => { engineB._masterKey = Buffer.alloc(32, 3); return { same: true }; },
    },
  };
  await runBackupNow(engineB);
  assert.equal(engineB.config.lastBackupMsgId, 10, 'must not advance lastBackupMsgId after key change in findLatestIndex');
  assert.equal(savedCount, 0);
  assert.equal(baseWrites, 0);
});

test('runBackupNow executes dirty follow-up pass even when first pass throws', async () => {
  const { runBackupNow } = require('../src/engine/engine-ops');
  let attempts = 0;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let savedCount = 0;
  const engine = {
    dataDir: os.tmpdir(),
    _backupTimer: null,
    _backupQueuePromise: null,
    _backupDirty: false,
    _backingUp: false,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 7),
    config: { lastBackupMsgId: 100 },
    saveConfig: () => { savedCount += 1; },
    index: { toJSON: () => ({ rev: 5, files: {} }), revision: () => 5 },
    syncCoordinator: { writeBase: () => {}, applyRemote: () => {} },
    _syncBeforeBackup: async () => true,
    tg: {
      peer: { channelId: 1n },
      backupIndex: async () => {
        attempts += 1;
        if (attempts === 1) {
          await firstStarted;
          throw new Error('transient backup boom');
        }
        return 101;
      },
      findLatestIndex: async (knownMsgId) => ({ msgId: knownMsgId, same: true }),
    },
    log: () => {},
  };

  const firstRun = runBackupNow(engine);
  const secondRun = runBackupNow(engine); // marks _backupDirty = true
  assert.equal(firstRun, secondRun, 'concurrent callers should coalesce onto the same queue promise');
  releaseFirst();
  await firstRun;

  assert.equal(attempts, 2, 'follow-up pass must run after first pass fails with _backupDirty=true');
  assert.equal(engine.config.lastBackupMsgId, 101);
  assert.equal(savedCount, 1);
  assert.equal(engine._backupDirty, false);
});

test('backupIndex does not coalesce across plain vs encrypted mode or different masterKey', async () => {
  const { TelegramStorage } = require('../src/telegram');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-coalesce-'));
  try {
    let uploads = 0;
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
    storage.peer = { channelId: { toString: () => '999' } };
    storage._uploadAndPinIndex = async () => {
      uploads += 1;
      return 200 + uploads;
    };
    const json = { rev: 1, files: { 'a.txt': { size: 1 } } };

    const msgPlain = await storage.backupIndex(json, dir, null, null);
    assert.equal(uploads, 1);
    assert.equal(storage._lastIndexBackupCoalesced, false);

    // Same plain JSON + same msgId -> coalesced (skip).
    const msgPlainSkip = await storage.backupIndex(json, dir, null, msgPlain);
    assert.equal(uploads, 1);
    assert.equal(msgPlainSkip, msgPlain);
    assert.equal(storage._lastIndexBackupCoalesced, true);

    // Enable encryption with same JSON -> must NOT skip.
    const keyA = Buffer.alloc(32, 0xaa);
    const msgEncA = await storage.backupIndex(json, dir, keyA, msgPlain);
    assert.equal(uploads, 2);
    assert.equal(storage._lastIndexBackupCoalesced, false);

    // Same JSON + same keyA + same msgId -> coalesced (skip).
    const msgEncASkip = await storage.backupIndex(json, dir, keyA, msgEncA);
    assert.equal(uploads, 2);
    assert.equal(msgEncASkip, msgEncA);
    assert.equal(storage._lastIndexBackupCoalesced, true);

    // Rotate key to keyB with same JSON -> must NOT skip.
    const keyB = Buffer.alloc(32, 0xbb);
    const msgEncB = await storage.backupIndex(json, dir, keyB, msgEncA);
    assert.equal(uploads, 3);
    assert.notEqual(msgEncB, msgEncA);
    assert.equal(storage._lastIndexBackupCoalesced, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
