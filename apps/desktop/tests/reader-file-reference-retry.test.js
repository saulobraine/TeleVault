'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('telegram');
const { TelegramStorage } = require('../src/telegram/storage');
require('../src/telegram/reader');

test('reader refreshes Telegram metadata when FILE_REFERENCE_EXPIRED is exposed in Error.message', async () => {
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  const part = { msgId: 77, chat: { id: 'channel-1' }, size: 4 };
  const staleMessage = { id: 77, media: { document: { id: 1n, accessHash: 2n, fileReference: Buffer.from('stale'), dcId: 2 } } };
  const freshMessage = { id: 77, media: { document: { id: 1n, accessHash: 2n, fileReference: Buffer.from('fresh'), dcId: 2 } } };
  const freshnessRequests = [];
  const references = [];
  storage._getMessage = async (_part, fresh) => { freshnessRequests.push(fresh); return fresh ? freshMessage : staleMessage; };
  storage._botPoolFor = () => ({ acquireEntry: async () => ({ id: 'primary', isPrimary: true }), releaseEntry() {} });
  storage.client = {
    getSender: async () => ({}),
    invokeWithSender: async (request) => {
      assert.ok(request instanceof Api.upload.GetFile);
      const ref = Buffer.from(request.location.fileReference).toString();
      references.push(ref);
      if (ref === 'stale') throw new Error('400: FILE_REFERENCE_EXPIRED (caused by upload.GetFile)');
      return { bytes: Buffer.from('data') };
    },
  };
  const result = await storage._getChunk(part, 0, {});
  assert.equal(result.toString(), 'data');
  assert.deepEqual(references, ['stale', 'fresh']);
  assert.deepEqual(freshnessRequests, [false, true], 'retry must request fresh Telegram metadata');
});

test('reader recognizes FILE_REFERENCE_EXPIRED from GramJS errorMessage', async () => {
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  const state = {};
  await storage._handleChunkError({ errorMessage: 'FILE_REFERENCE_EXPIRED' }, 0, state);
  assert.equal(state.refRefresh, true);
});
