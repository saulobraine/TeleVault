'use strict';
// Briefing Cipher (Seguranca-CrossStack-2026-12-10-Cipher): SESSION_REVOKED
// e afins nao podem ser tratados como transiente. Sem guarda explicita em
// _sendPartWithRetry/_sendMedia, um erro revogado cujo texto casa a regex
// de transiente por acidente (ex.: "...disconnected: SESSION_REVOKED...",
// ou sender desconectado apos revogacao) entra no caminho de retry em vez
// de abortar na hora. Guarda: SESSION_REVOKED_RE antes do teste transiente.
const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');

function revokedError() {
  const err = new Error('disconnected: SESSION_REVOKED');
  err.errorMessage = 'SESSION_REVOKED';
  err.code = 401;
  return err;
}

test('guarda: SESSION_REVOKED em _sendPartWithRetry lanca na 1a tentativa, sem retry', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  let attempts = 0;
  let released = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({
      send: async () => { attempts++; throw revokedError(); },
    }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    /SESSION_REVOKED/,
  );
  assert.equal(attempts, 1);
  assert.equal(state.retries, 0);
  assert.equal(released, 1);
});

test('guarda: SESSION_REVOKED com sender desconectado nao retenta em _sendPartWithRetry', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  let attempts = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => false } }, lane: { index: 0 } }),
    senderFor: async () => ({
      send: async () => { attempts++; throw revokedError(); },
    }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    /SESSION_REVOKED/,
  );
  assert.equal(attempts, 1);
  assert.equal(state.retries, 0);
});

test('guarda: SESSION_REVOKED em _sendMedia lanca na 1a tentativa, sem retry', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  let calls = 0;
  storage.client = {
    invoke: async () => { calls++; throw revokedError(); },
    getResponseMessage: async () => ({ id: 1 }),
  };
  storage._mediaPool = {
    run: async (task) => task(),
    notifySuccess: () => {},
    notifyFlood: () => {},
  };
  await assert.rejects(storage._sendMedia('peer', 'handle', 'cap', 'file.bin', { v: 1, operationId: 'revoked', randomId: '123', ownerId: 'primary', state: 'pending', updatedAt: Date.now() }), /SESSION_REVOKED/);
  assert.equal(calls, 1);
});
