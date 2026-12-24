'use strict';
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

test('ConnectivityMonitor: reaches offline only after the configured failure threshold', async (t) => {
  const results = [
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
    { google: false, cloudflare: false },
  ];
  const monitor = new ConnectivityMonitor({
    probe: async () => results.shift(),
    failureThreshold: 3,
  });
  t.after(() => monitor.stop());

  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'unstable');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'unstable');
  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'offline');
  assert.equal(monitor.isAvailable, false);
});

test('ConnectivityMonitor: waiters resume only after recovery threshold', async (t) => {
  const results = [
    { google: false, cloudflare: false },
    { google: true, cloudflare: false },
    { google: true, cloudflare: true },
  ];
  const monitor = new ConnectivityMonitor({
    probe: async () => results.shift(),
    failureThreshold: 1,
    recoveryThreshold: 2,
  });
  t.after(() => monitor.stop());

  await monitor.checkNow();
  assert.equal(monitor.snapshot.state, 'offline');
  let resumed = false;
  const waiting = monitor.waitUntilAvailable().then(() => { resumed = true; });
  await monitor.checkNow();
  assert.equal(resumed, false);
  await monitor.checkNow();
  await waiting;
  assert.equal(monitor.snapshot.state, 'online');
});

test('ConnectivityMonitor: stop rejects connectivity waiters', async (t) => {
  const monitor = new ConnectivityMonitor({ probe: async () => ({ google: false, cloudflare: false }), failureThreshold: 1 });
  t.after(() => monitor.stop());

  await monitor.checkNow();
  let settled;
  const waiting = monitor.waitUntilAvailable().then(() => { settled = 'resolved'; }, (error) => { settled = error.code; });
  monitor.stop();
  await waiting;
  assert.equal(settled, 'ENETDOWN');
  assert.equal(monitor.snapshot.state, 'stopped');
});
