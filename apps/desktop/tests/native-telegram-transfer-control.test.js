'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  bindNativeTransferControl,
  createNativeTelegramTransferControl,
} = require('../src/native/telegram-transfer-control');

test('native control adapter maps cancellation and pause callbacks for GramJS', async () => {
  let cancelled = false;
  let waits = 0;
  const actions = [];
  const native = {
    pause: () => actions.push('pause'),
    resume: () => actions.push('resume'),
    cancel: () => { actions.push('cancel'); cancelled = true; },
    isCancelled: () => cancelled,
    waitUntilRunning: async () => { waits += 1; },
  };

  const callbacks = bindNativeTransferControl(native);
  assert.equal(callbacks.isCancelled(), false);
  await callbacks.waitIfPaused();
  assert.equal(waits, 1);
  callbacks.pause();
  callbacks.resume();
  assert.deepEqual(actions, ['pause', 'resume']);

  callbacks.cancel();
  assert.equal(callbacks.isCancelled(), true);
  await callbacks.waitIfPaused();
  assert.equal(waits, 2);
  assert.deepEqual(actions, ['pause', 'resume', 'cancel']);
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

test('native transfer control remains disabled unless explicitly opted in', () => {
  let created = false;
  const control = createNativeTelegramTransferControl(false, () => {
    created = true;
    throw new Error('must not load native code');
  });

  assert.equal(control, null);
  assert.equal(created, false);
});

test('native transfer control loader failure safely leaves TypeScript as fallback', () => {
  let reported;
  const control = createNativeTelegramTransferControl(
    true,
    () => { throw new Error('native module unavailable'); },
    (error) => { reported = error; },
  );

  assert.equal(control, null);
  assert.match(reported.message, /native module unavailable/);
});
