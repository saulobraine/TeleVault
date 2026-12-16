'use strict';
// Fase 2, hipótese 1: _sendMedia lia só err.errorMessage ao testar
// TRANSIENT_MEDIA_RE. Erro transiente de mídia com texto só em .message
// (ex.: Error('socket hang up')) caía no throw imediato em vez de retentar
// até o teto de 5 tentativas — mesma classe do defeito corrigido em
// _sendPartWithRetry na Fase 1, sem extractTelegramErrorText aqui.
const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');

function makeStorage(sendFileImpl) {
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: () => {},
  });
  storage.client = { sendFile: sendFileImpl };
  let runs = 0;
  storage._mediaPool = {
    run: async (task) => { runs++; return task(); },
    notifySuccess: () => {},
    notifyFlood: () => {},
  };
  return { storage, getRuns: () => runs };
}

test('Fase2 H1: transiente em .message no sendMedia retenta e conclui', async () => {
  let calls = 0;
  const { storage, getRuns } = makeStorage(async () => {
    calls++;
    if (calls === 1) throw new Error('socket hang up');
    return { id: 42 };
  });
  const msg = await storage._sendMedia('peer', 'handle', 'cap');
  assert.equal(msg.id, 42);
  assert.equal(calls, 2);
  assert.equal(getRuns(), 2);
});

test('Fase2 H1: read ECONNRESET em .message no sendMedia retenta e conclui', async () => {
  let calls = 0;
  const { storage } = makeStorage(async () => {
    calls++;
    if (calls === 1) {
      const err = new Error('read ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    return { id: 43 };
  });
  const msg = await storage._sendMedia('peer', 'handle', 'cap');
  assert.equal(msg.id, 43);
  assert.equal(calls, 2);
});

test('Fase2 H1: transiente so em .errorMessage mantem o retry atual (guarda)', async () => {
  let calls = 0;
  const { storage } = makeStorage(async () => {
    calls++;
    if (calls === 1) {
      const err = new Error('boom');
      err.errorMessage = 'TIMEOUT';
      throw err;
    }
    return { id: 44 };
  });
  const msg = await storage._sendMedia('peer', 'handle', 'cap');
  assert.equal(msg.id, 44);
  assert.equal(calls, 2);
});
