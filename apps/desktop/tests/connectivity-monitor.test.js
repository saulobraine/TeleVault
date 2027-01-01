'use strict';

/**
 * Connectivity monitor — failure hysteresis, partial outage, parked waiters,
 * cancellation and stop/restart. Pure logic, dependencies injected (probe fake).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConnectivityMonitor } = require('../src/network/connectivity-monitor');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('ConnectivityMonitor: waitUntilAvailable does not treat unknown state as online', async (t) => {
  const probe = deferred();
  const monitor = new ConnectivityMonitor({ probe: () => probe.promise, intervalMs: 60_000 });
  t.after(() => monitor.stop());

  monitor.start();
  assert.equal(monitor.snapshot.state, 'unknown');
  assert.equal(monitor.isAvailable, false);

  let settled = false;
  const waiting = monitor.waitUntilAvailable().then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'must wait for the first reachability result');

  probe.resolve({ google: true, cloudflare: true });
  await waiting;
  assert.equal(monitor.snapshot.state, 'online');
  assert.equal(monitor.isAvailable, true);
});

test('ConnectivityMonitor only declares offline after consecutive failures and recovers with hysteresis', async () => {
  const results = [
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
    { google: true, cloudflare: false },
    { google: true, cloudflare: true },
  ];
  const transitions = [];
  const monitor = new ConnectivityMonitor({
    probe: async () => results.shift(),
    failureThreshold: 3,
    recoveryThreshold: 2,
    onStateChange: (snapshot) => transitions.push(snapshot.state),
  });

  await monitor.checkNow();
  await monitor.checkNow();
  assert.notEqual(monitor.snapshot.state, 'offline');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'offline');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'offline');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'online');
  assert.deepEqual(transitions, ['unstable', 'offline', 'online']);
  monitor.stop();
});

test('ConnectivityMonitor exposes partial endpoint failure as unstable after unstableThreshold without pausing connectivity', async () => {
  const monitor = new ConnectivityMonitor({
    probe: async () => ({ google: true, cloudflare: false }),
    unstableThreshold: 2,
  });
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'online');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'unstable');
  assert.equal(monitor.isAvailable, true);
  monitor.stop();
});

test('waitUntilAvailable parks while offline and resumes after recovery', async () => {
  const results = [
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
    { google: true, cloudflare: true },
    { google: true, cloudflare: true },
  ];
  const monitor = new ConnectivityMonitor({
    probe: async () => results.shift(),
    failureThreshold: 3,
    recoveryThreshold: 2,
  });
  await monitor.checkNow();
  await monitor.checkNow();
  await monitor.checkNow();
  let resumed = false;
  const waiting = monitor.waitUntilAvailable().then(() => { resumed = true; });
  await Promise.resolve();
  assert.equal(resumed, false);
  await monitor.checkNow();
  await monitor.checkNow();
  await waiting;
  assert.equal(resumed, true);
  monitor.stop();
});

test('waitUntilAvailable is cancellable without leaking a waiter', async () => {
  const monitor = new ConnectivityMonitor({
    probe: async () => ({ google: false, cloudflare: false }),
    failureThreshold: 1,
  });
  await monitor.checkNow();
  let cancel;
  const isCancelled = Object.assign(() => false, {
    onCancel: (fn) => { cancel = fn; return () => { cancel = null; }; },
  });
  const waiting = monitor.waitUntilAvailable(isCancelled);
  cancel();
  await assert.rejects(waiting, (error) => error.code === 'ECONNABORTED');
  assert.equal(monitor.pendingWaiters, 0);
  monitor.stop();
});

test('stop rejects parked transfers and releases connectivity waiters', async () => {
  const monitor = new ConnectivityMonitor({
    probe: async () => ({ google: false, cloudflare: false }),
    failureThreshold: 1,
  });
  await monitor.checkNow();
  const waiting = monitor.waitUntilAvailable();
  monitor.stop();
  await assert.rejects(waiting, (error) => error.code === 'ENETDOWN');
  assert.equal(monitor.pendingWaiters, 0);
});

// Regression: stop() used to latch a permanent _stopped flag, so a later
// start() was a no-op and the monitor could never resume after a restart.
test('start after stop resumes probing and leaves the stopped state', async () => {
  const monitor = new ConnectivityMonitor({
    probe: async () => ({ google: true, cloudflare: true }),
  });
  await monitor.checkNow();
  monitor.stop();
  assert.equal(monitor.snapshot.state, 'stopped');

  monitor.start();
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'online');
  assert.equal(monitor.isAvailable, true);
  monitor.stop();
});

test('Engine.state exposes connectivity diagnostics for the renderer and support logs', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { Engine } = require('../src/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-connectivity-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({ dataDir: dir, rclonePath: '', config: {} });
  assert.equal(engine.state().connectivity.state, 'unknown');
  assert.equal(engine.state().connectivity.endpoints, null);
  engine.stopConnectivityMonitor();
});

test('shutdownEngine stops connectivity monitor only after backupNow finishes and logs backup errors', async () => {
  const { shutdownEngine } = require('../src/engine/engine-mount');
  const events = [];
  const logs = [];
  const engine = {
    vfsDrainer: { stop: () => events.push('vfs-stop') },
    _pararTimers: () => events.push('timers-stop'),
    miniaturas: { parar: () => events.push('thumbs-stop') },
    _mountPromise: null,
    _nativeMount: null,
    mounter: { unmount: async () => events.push('unmount') },
    index: { revision: () => 3, saveNow: () => events.push('save'), flushSave: async () => events.push('flush') },
    _backupTimer: setTimeout(() => {}, 60_000),
    _backupDeadlineTimer: null,
    _backupPendingSince: Date.now(),
    backupNow: async () => { events.push('backup-now'); throw new Error('backup-boom'); },
    stopConnectivityMonitor: () => events.push('monitor-stop'),
    server: null,
    status: 'conectado',
    vaultManager: { clearKeys: () => events.push('clear-keys') },
    log: (...args) => logs.push(args.join(' ')),
  };
  await shutdownEngine(engine);
  assert.ok(events.indexOf('backup-now') < events.indexOf('monitor-stop'), 'backupNow must run before monitor stops');
  assert.ok(logs.some((line) => line.includes('backup-boom')), 'shutdown backup error must be logged');
});
