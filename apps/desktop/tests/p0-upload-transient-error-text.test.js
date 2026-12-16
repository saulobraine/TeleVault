'use strict';
// P0 hypothesis: a part send that fails with a plain Error carrying the
// transient network text in .message (not .errorMessage) and with the
// sender still reporting connected must be retried, like GramJS upstream
// does after a disconnect. Today _sendPartWithRetry only reads
// err.errorMessage, so Error('socket hang up') / Error('read ECONNRESET')
// abort the whole upload on the first transient blip.
const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');

function makeStorage(senderSend) {
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: () => {},
  });
  let released = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({ send: senderSend }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  return { storage, getReleased: () => released };
}

test('P0: erro transiente em .message (socket hang up) retenta a parte e conclui', async () => {
  let attempts = 0;
  const { storage, getReleased } = makeStorage(async () => {
    attempts++;
    if (attempts === 1) throw new Error('socket hang up');
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);
  assert.equal(attempts, 2);
  assert.equal(state.retries, 1);
  assert.equal(getReleased(), 2);
});

test('P0: erro transiente com code ECONNRESET e .message retenta a parte e conclui', async () => {
  let attempts = 0;
  const { storage } = makeStorage(async () => {
    attempts++;
    if (attempts === 1) {
      const err = new Error('read ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);
  assert.equal(attempts, 2);
  assert.equal(state.retries, 1);
});

test('P0: erro transiente so em .errorMessage mantem o retry atual (guarda)', async () => {
  let attempts = 0;
  const { storage } = makeStorage(async () => {
    attempts++;
    if (attempts === 1) {
      const err = new Error('boom');
      err.errorMessage = 'TIMEOUT';
      throw err;
    }
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);
  assert.equal(attempts, 2);
  assert.equal(state.retries, 1);
});
