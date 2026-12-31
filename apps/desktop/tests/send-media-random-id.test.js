'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const bigInt = require('big-integer');
const { Api } = require('telegram');
const { CustomFile } = require('telegram/client/uploads');
const { deriveSendMediaRandomId, sendFileWithRandomId } = require('../src/telegram/send-media');

test('publication randomId is deterministic per file operation and part', () => {
  const first = deriveSendMediaRandomId('operation-file-id', 3);
  assert.equal(first, deriveSendMediaRandomId('operation-file-id', 3));
  assert.notEqual(first, deriveSendMediaRandomId('operation-file-id', 4));
  assert.notEqual(first, deriveSendMediaRandomId('another-file-id', 3));
  assert.match(first, /^[1-9][0-9]*$/);
  assert.ok(BigInt(first) < (1n << 63n));
});

test('sendFileWithRandomId puts the caller identity in messages.SendMedia', async () => {
  const inputFile = new Api.InputFile({ id: bigInt('123'), parts: 1, name: 'part.bin', md5Checksum: '' });
  let capturedRequest = null;
  let invoked = 0;
  const expectedMessage = { id: 77 };
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async (request) => { invoked++; capturedRequest = request; return { updates: [] }; },
    _getResponseMessage: (request, result, peer) => {
      assert.equal(request, capturedRequest);
      assert.equal(result.updates.length, 0);
      assert.equal(peer.channelId.toString(), '5');
      return expectedMessage;
    },
  };
  const result = await sendFileWithRandomId(client, { channelId: bigInt('5') }, {
    file: inputFile, caption: '', forceDocument: true, workers: 1,
  }, '1234567890123456789');
  assert.equal(result, expectedMessage);
  assert.equal(invoked, 1);
  assert.ok(capturedRequest instanceof Api.messages.SendMedia);
  assert.equal(capturedRequest.randomId.toString(), '1234567890123456789');
  assert.equal(capturedRequest.message, '');
});

test('sendFileWithRandomId aceita InputFileBig', async () => {
  const inputFile = new Api.InputFileBig({ id: bigInt('987'), parts: 3, name: 'large.bin' });
  let capturedRequest = null;
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async (request) => { capturedRequest = request; return { updates: [] }; },
    _getResponseMessage: () => ({ id: 78 }),
  };
  const message = await sendFileWithRandomId(client, { channelId: bigInt('5') }, {
    file: inputFile, caption: 'large', forceDocument: true, workers: 2,
  }, '1234567890123456790');
  assert.equal(message.id, 78);
  assert.ok(capturedRequest.media instanceof Api.InputMediaUploadedDocument);
  assert.equal(capturedRequest.randomId.toString(), '1234567890123456790');
});

test('sendFileWithRandomId publica CustomFile via SaveFilePart e SendMedia com a mesma identidade', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-send-media-custom-'));
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'custom.bin');
  await fs.writeFile(filePath, Buffer.alloc(64, 3));
  const customFile = new CustomFile('custom.bin', 64, filePath);
  let uploadedParts = 0;
  let capturedRequest = null;
  const sender = {
    async send(request) {
      assert.ok(request instanceof Api.upload.SaveFilePart);
      uploadedParts++;
      return true;
    },
    isConnected: () => true,
  };
  const client = {
    session: { dcId: 2 },
    getInputEntity: async (peer) => peer,
    getSender: async () => sender,
    invoke: async (request) => { capturedRequest = request; return { updates: [] }; },
    _getResponseMessage: () => ({ id: 79 }),
  };
  const message = await sendFileWithRandomId(client, { channelId: bigInt('5') }, {
    file: customFile, caption: 'custom', forceDocument: true, workers: 1,
  }, '1234567890123456791');
  assert.equal(message.id, 79);
  assert.equal(uploadedParts, 1);
  assert.ok(capturedRequest instanceof Api.messages.SendMedia);
  assert.ok(capturedRequest.media instanceof Api.InputMediaUploadedDocument);
  assert.equal(capturedRequest.randomId.toString(), '1234567890123456791');
});

test('journal registra sending antes do invoke e confirmed somente após a resposta', async () => {
  const inputFile = new Api.InputFile({ id: bigInt('789'), parts: 1, name: 'part.bin', md5Checksum: '' });
  const states = [];
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async () => { states.push('invoke'); return { updates: [] }; },
    _getResponseMessage: () => ({ id: 87 }),
  };
  await sendFileWithRandomId(client, { channelId: bigInt('5') }, {
    file: inputFile, forceDocument: true,
    onPublicationState: async (status, msgId) => { states.push(status === 'confirmed' ? `${status}:${msgId}` : status); },
  }, '1234567890123456792');
  assert.deepEqual(states, ['sending', 'invoke', 'confirmed:87']);
});

test('SendMedia classifica rejeição RPC tipada como definitiva e permite fallback seguro', async () => {
  const inputFile = new Api.InputFile({ id: bigInt('455'), parts: 1, name: 'part.bin', md5Checksum: '' });
  const states = [];
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async () => { throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), { errorMessage: 'CHAT_ADMIN_REQUIRED', code: 400 }); },
    _getResponseMessage: () => ({ id: 1 }),
  };
  await assert.rejects(
    sendFileWithRandomId(client, { channelId: bigInt('5') }, {
      file: inputFile, forceDocument: true,
      onPublicationState: async (status) => { states.push(status); },
    }, '1234567890123456788'),
    (error) => error.isMediaCommitAmbiguous === false && error.errorMessage === 'CHAT_ADMIN_REQUIRED',
  );
  assert.deepEqual(states, ['sending', 'rejected']);
});

test('SendMedia marca falha após invoke como resultado ambíguo', async () => {
  const inputFile = new Api.InputFile({ id: bigInt('456'), parts: 1, name: 'part.bin', md5Checksum: '' });
  const states = [];
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); },
    _getResponseMessage: () => ({ id: 1 }),
  };
  await assert.rejects(
    sendFileWithRandomId(client, { channelId: bigInt('5') }, {
      file: inputFile, forceDocument: true,
      onPublicationState: async (status) => { states.push(status); },
    }, '1234567890123456789'),
    (error) => error.isMediaCommitAmbiguous === true && error.randomId === '1234567890123456789',
  );
  assert.deepEqual(states, ['sending', 'unknown']);
});

test('SendMedia keeps RANDOM_ID_DUPLICATE ambiguous and retains the original lease', async () => {
  const inputFile = new Api.InputFile({ id: bigInt('457'), parts: 1, name: 'part.bin', md5Checksum: '' });
  const states = [];
  const client = {
    getInputEntity: async (peer) => peer,
    invoke: async () => { throw Object.assign(new Error('RANDOM_ID_DUPLICATE'), { errorMessage: 'RANDOM_ID_DUPLICATE', code: 400 }); },
    _getResponseMessage: () => ({ id: 1 }),
  };
  await assert.rejects(
    sendFileWithRandomId(client, { channelId: bigInt('5') }, {
      file: inputFile, forceDocument: true,
      onPublicationState: async (status) => { states.push(status); },
    }, '1234567890123456787'),
    (error) => error.isMediaCommitAmbiguous === true && error.randomId === '1234567890123456787',
  );
  assert.deepEqual(states, ['sending', 'unknown']);
});
