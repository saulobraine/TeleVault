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
    let failure;
    await assert.rejects(() => storage._sendMedia('peer', 'handle', 'cap'), (error) => {
      failure = error;
      return /socket hang up|ECONNRESET|boom/.test(error.message);
    });
    assert.equal(failure.isMediaCommitAmbiguous, true, 'caller must not auto-retry an ambiguous media commit');
    assert.equal(calls, 1, 'a mesma operação de publicação não deve ganhar outro randomId');
    assert.equal(getRuns(), 1);
  });
}

test('fallback sendFile marca resultado de publicação ambíguo para impedir retry externo', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-media-ambiguous-'));
  try {
    const filePath = path.join(dir, 'small.bin');
    fs.writeFileSync(filePath, Buffer.from('small'));
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
    storage.peer = {};
    const owner = { id: 'primary', name: 'Principal', isPrimary: true, pool: { laneCount: 1 } };
    storage._botPoolFor = () => ({ acquireEntry: async () => owner, releaseEntry() {}, acquirePrimaryEntry: () => owner });
    storage._botSessionManagerFor = () => ({});
    storage._tryParallelUpload = async () => null;
    storage._uploadByteBucketFor = () => ({ consume: async () => {} });
    storage.client = { sendFile: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); } };
    await assert.rejects(storage.uploadFile(filePath, 'small.bin'), (error) => error.isMediaCommitAmbiguous === true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
