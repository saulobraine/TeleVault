'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');

test('_sendPartWithRetry aplica timeout por parte e retenta ate concluir', async () => {
  const logs = [];
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: (...args) => logs.push(args.join(' ')),
  });
  storage._partSendTimeoutMs = 40;

  let attempts = 0;
  let released = 0;
  const fakePool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({
      send: async () => {
        attempts++;
        if (attempts === 1) {
          // Hang forever on first attempt to trigger per-part timeout
          return new Promise(() => {});
        }
        return true;
      },
    }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  storage._botPool = fakePool;

  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);

  assert.equal(attempts, 2);
  assert.equal(state.retries, 1);
  assert.equal(released, 2);
  assert.ok(logs.some((line) => /timeout|expirou/i.test(line)));
});
