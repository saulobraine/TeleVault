'use strict';
// A resposta perdida de messages.SendMedia tem resultado remoto ambiguo:
// repetir client.sendFile cria outro randomId e pode publicar mensagem duplicada.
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
  let floods = 0;
  storage._mediaPool = {
    run: async (task) => { runs++; return task(); },
    notifySuccess: () => {},
    notifyFlood: () => { floods++; },
  };
  return { storage, getRuns: () => runs, getFloods: () => floods };
}

for (const [label, makeError] of [
  ['socket hang up em .message', () => new Error('socket hang up')],
  ['read ECONNRESET em .message', () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
  ['TIMEOUT em .errorMessage', () => Object.assign(new Error('boom'), { errorMessage: 'TIMEOUT' })],
]) {
  test(`SendMedia nao repete resultado ambiguo: ${label}`, async () => {
    let calls = 0;
    const { storage, getRuns } = makeStorage(async () => {
      calls++;
      throw makeError();
    });
    await assert.rejects(() => storage._sendMedia('peer', 'handle', 'cap'), /socket hang up|ECONNRESET|boom/);
    assert.equal(calls, 1, 'a mesma operação de publicação não deve ganhar outro randomId');
    assert.equal(getRuns(), 1);
  });
}

test('cancelamento enquanto aguarda lane impede iniciar SendMedia', async () => {
  let cancelled = false;
  let startTask;
  let sends = 0;
  const { storage } = makeStorage(async () => { sends++; return { id: 1 }; });
  storage._mediaPool.run = (task) => new Promise((resolve, reject) => {
    startTask = () => Promise.resolve().then(task).then(resolve, reject);
  });
  const pending = storage._sendMedia('peer', 'handle', 'cap', () => cancelled);
  cancelled = true;
  await startTask();
  await assert.rejects(pending, (error) => error.code === 'ECONNABORTED');
  assert.equal(sends, 0, 'a tarefa enfileirada deve verificar cancelamento antes do RPC');
});

test('cancelamento preserva a marca de resultado ambiguo do SendMedia', async () => {
  let cancelled = false;
  const { storage } = makeStorage(async () => {
    cancelled = true;
    throw Object.assign(new Error('read ECONNRESET'), { isMediaCommitAmbiguous: true });
  });
  await assert.rejects(
    () => storage._sendMedia('peer', 'handle', 'cap', () => cancelled, undefined, undefined, undefined, '123456789'),
    (error) => error.code === 'ECONNABORTED' && error.isMediaCommitAmbiguous === true,
  );
});

test('SendMedia ainda retenta FLOOD_WAIT explicito, que confirma rejeicao do servidor', async () => {
  let calls = 0;
  const { storage, getRuns, getFloods } = makeStorage(async () => {
    calls++;
    if (calls === 1) {
      const err = new Error('FLOOD_WAIT_1');
      err.errorMessage = 'FLOOD_WAIT_1';
      err.seconds = 1;
      throw err;
    }
    return { id: 44 };
  });
  const msg = await storage._sendMedia('peer', 'handle', 'cap');
  assert.equal(msg.id, 44);
  assert.equal(calls, 2);
  assert.equal(getRuns(), 2);
  assert.equal(getFloods(), 1);
});
