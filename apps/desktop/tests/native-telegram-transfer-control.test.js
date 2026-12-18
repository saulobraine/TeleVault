'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bindNativeTransferControl } = require('../src/native/telegram-transfer-control');

test('native control adapter maps cancellation and pause callbacks for GramJS', async () => {
  let cancelled = false;
  let waits = 0;
  const native = {
    isCancelled: () => cancelled,
    waitUntilRunning: async () => { waits += 1; },
  };

  const callbacks = bindNativeTransferControl(native);
  assert.equal(callbacks.isCancelled(), false);
  await callbacks.waitIfPaused();
  assert.equal(waits, 1);

  cancelled = true;
  assert.equal(callbacks.isCancelled(), true);
  await callbacks.waitIfPaused();
  assert.equal(waits, 2);
});

test('native control adapter propagates cancellation while GramJS waits on pause', async () => {
  const cancellation = new Error('Transfer was cancelled');
  const callbacks = bindNativeTransferControl({
    isCancelled: () => true,
    waitUntilRunning: async () => { throw cancellation; },
  });

  assert.equal(callbacks.isCancelled(), true);
  await assert.rejects(callbacks.waitIfPaused(), (error) => error === cancellation);
});
