'use strict';
// The publication request must carry one stable randomId; ambiguous results are never
// retried through a second account or through a fresh GramJS sendFile call.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramStorage } = require('../src/telegram');
const { Api } = require('telegram');

function makeStorage(invokeImpl) {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  const requests = [];
  storage.client = {
    invoke: async (request) => { requests.push(request); return invokeImpl(request, requests.length); },
    getResponseMessage: async () => ({ id: 44 }),
  };
  let runs = 0;
  let floods = 0;
  storage._mediaPool = {
    run: async (task) => { runs++; return task(); },
    notifySuccess: () => {},
    notifyFlood: () => { floods++; },
  };
  return { storage, requests, getRuns: () => runs, getFloods: () => floods };
}

const publication = () => ({
  v: 1, operationId: 'put-1:part:0', randomId: '1234567890123',
  ownerId: 'primary', state: 'pending', updatedAt: Date.now(),
});

for (const [label, makeError] of [
  ['socket hang up', () => new Error('socket hang up')],
  ['ECONNRESET', () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
  ['TIMEOUT', () => Object.assign(new Error('boom'), { errorMessage: 'TIMEOUT' })],
]) {
  test(`SendMedia preserva resultado ambiguo sem fallback: ${label}`, async () => {
    const { storage, requests, getRuns } = makeStorage(() => { throw makeError(); });
    let failure;
    await assert.rejects(
      () => storage._sendMedia('peer', { size: 4 }, 'cap', 'file.bin', publication()),
      (error) => { failure = error; return /socket hang up|ECONNRESET|boom/.test(error.message); },
    );
    assert.equal(failure.isMediaCommitAmbiguous, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].randomId.toString(), '1234567890123');
    assert.equal(getRuns(), 1);
  });
}

test('FLOOD_WAIT confirmado repete a requisição com o mesmo randomId', async () => {
  const { storage, requests, getRuns, getFloods } = makeStorage((_request, count) => {
    if (count === 1) {

      const err = new Error('FLOOD_WAIT_1');
      err.errorMessage = 'FLOOD_WAIT_1';
      err.seconds = 1;
      throw err;
    }
    return {};
  });
  const msg = await storage._sendMedia('peer', { size: 4 }, 'cap', 'file.bin', publication());
  assert.equal(msg.id, 44);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].randomId.toString(), requests[1].randomId.toString());
  assert.equal(getRuns(), 2);
  assert.equal(getFloods(), 1);
});
test('cancelamento enquanto aguarda lane impede iniciar SendMedia', async () => {
  let cancelled = false;
  let startTask;
  let sends = 0;
  const { storage } = makeStorage(async () => { sends++; return { id: 1 }; });
  storage._mediaPool.run = (task) => new Promise((resolve, reject) => {
    startTask = () => Promise.resolve().then(task).then(resolve, reject);
  });
  const pending = storage._sendMedia('peer', 'handle', 'cap', 'file.bin', publication(), () => cancelled);
  cancelled = true;
  await startTask();
  await assert.rejects(pending, (error) => error.code === 'ECONNABORTED');
  assert.equal(sends, 0, 'a tarefa enfileirada deve verificar cancelamento antes do RPC');
});

test('cancelamento preserva a marca de resultado ambiguo do SendMedia', async () => {
  let cancelled = false;
  const { storage } = makeStorage(async () => {
    cancelled = true;
    throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  });
  await assert.rejects(
    () => storage._sendMedia('peer', 'handle', 'cap', 'file.bin', publication(), () => cancelled),
    (error) => error.code === 'ECONNABORTED' && error.isMediaCommitAmbiguous === true,
  );
});


test('resposta perdida seguida de reinício repete SendMedia com o mesmo randomId e owner', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-publication-retry-'));
  try {
    const filePath = path.join(dir, 'payload.bin');
    fs.writeFileSync(filePath, 'payload');
    const ownerPool = { laneCount: 1, run: async (fn) => fn(), notifySuccess() {}, notifyFlood() {} };
    const owner = { id: 'primary', name: 'Principal', isPrimary: true, pool: ownerPool };
    const makeBotPool = (recovered) => ({
      acquireEntry: async () => { assert.equal(recovered, false); return owner; },
      acquireEntryById: async (id) => { assert.equal(recovered, true); assert.equal(id, 'primary'); return owner; },
      releaseEntry() {},
    });
    const requests = [];
    let calls = 0;
    const makeClient = () => ({
      invoke: async (request) => {
        requests.push(request);
        calls++;
        if (calls === 1) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        return {};
      },
      getResponseMessage: async () => ({ id: 321 }),
    });
    const first = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: dir });
    first.peer = {};
    first.client = makeClient();
    first._botPoolFor = () => makeBotPool(false);
    first._botSessionManagerFor = () => ({});
    first._tryParallelUpload = async () => ({ size: 7 });
    first._mediaPool = ownerPool;
    await assert.rejects(() => first.uploadFile(filePath, 'payload.bin', '', undefined, undefined, undefined, undefined, 'stable-put-part'), (error) => error.isMediaCommitAmbiguous === true);

    const restarted = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: dir });
    restarted.peer = {};
    restarted.client = makeClient();
    restarted._botPoolFor = () => makeBotPool(true);
    restarted._botSessionManagerFor = () => ({});
    restarted._tryParallelUpload = async () => ({ size: 7 });
    restarted._mediaPool = ownerPool;
    const result = await restarted.uploadFile(filePath, 'payload.bin', '', undefined, undefined, undefined, undefined, 'stable-put-part');
    assert.equal(result.msgId, 321);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].randomId.toString(), requests[1].randomId.toString());
    const record = await restarted._publicationJournal.load('stable-put-part');
    assert.equal(record.state, 'confirmed');
    assert.equal(record.ownerId, 'primary');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallback de upload simples publica via SendMedia com randomId persistível', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-media-idempotent-'));
  try {
    const filePath = path.join(dir, 'small.bin');
    fs.writeFileSync(filePath, Buffer.from('small'));
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: dir });
    storage.peer = {};
    const mediaPool = { laneCount: 1, run: async (fn) => fn(), notifySuccess() {}, notifyFlood() {} };
    storage._mediaPool = mediaPool;
    const owner = { id: 'primary', name: 'Principal', isPrimary: true, pool: mediaPool };
    storage._botPoolFor = () => ({ acquireEntry: async () => owner, releaseEntry() {} });
    storage._botSessionManagerFor = () => ({});
    storage._tryParallelUpload = async () => null;
    storage._uploadByteBucketFor = () => ({ consume: async () => {} });
    let uploaded = 0;
    let request;
    storage.client = {
      uploadFile: async () => { uploaded++; return { size: 5 }; },
      invoke: async (req) => { request = req; return {}; },
      getResponseMessage: async () => ({ id: 99 }),
    };
    const result = await storage.uploadFile(filePath, 'small.bin', '', undefined, undefined, undefined, undefined, 'stable-op-1');
    assert.equal(uploaded, 1);
    assert.equal(request.randomId.toString().length > 0, true);
    assert.equal(result.msgId, 99);
    const persisted = await storage._publicationJournal.load('stable-op-1');
    assert.equal(persisted.state, 'confirmed');
    assert.equal(persisted.msgId, 99);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('SendMedia preserva entidades avançadas de caption sem recalcular offsets UTF-16', async () => {
  const { storage, requests } = makeStorage(() => ({}));
  const bold = new Api.MessageEntityBold({ offset: 2, length: 4 });
  await storage._sendMedia('peer', { size: 4 }, '😀bold', 'file.bin', publication(), undefined, undefined, undefined, [bold]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].message, '😀bold');
  assert.equal(requests[0].entities.length, 1);
  assert.equal(requests[0].entities[0].offset, 2);
  assert.equal(requests[0].entities[0].length, 4);
});

test('caption entity fora dos limites é rejeitada antes de iniciar upload', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-caption-entities-'));
  try {
    const filePath = path.join(dir, 'payload.bin');
    fs.writeFileSync(filePath, 'payload');
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
    storage._botPoolFor = () => { throw new Error('pool não deve ser adquirido para caption inválida'); };
    await assert.rejects(
      () => storage.uploadFile(filePath, 'payload.bin', 'abc', undefined, undefined, undefined, undefined, 'caption-invalid', [{ offset: 2, length: 2 }]),
      /Caption entity fora dos limites/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
