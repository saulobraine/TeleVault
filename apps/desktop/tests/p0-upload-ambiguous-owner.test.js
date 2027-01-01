'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TelegramStorage } = require('../src/telegram');

test('resultado ambiguo do bot nao troca para primary e preserva o randomId', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-owner-ambiguous-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'part.bin');
  fs.writeFileSync(file, Buffer.alloc(128, 7));

  const randomId = '1234567890123456789';
  let botCalls = 0;
  let primaryCalls = 0;
  let capturedRandomId = null;
  const botEntry = {
    id: 'bot-1', name: 'Bot 1', token: 'token', isPrimary: false,
    pool: { laneCount: 2, run: (task) => task(), notifySuccess() {}, notifyFlood() {} },
    client: {
      sendFile: async (_peer, options) => {
        botCalls++;
        capturedRandomId = options.randomId;
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    },
  };
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 2, run: (task) => task(), notifySuccess() {}, notifyFlood() {} },
    client: { sendFile: async () => { primaryCalls++; return { id: 99 }; } },
  };
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage.peer = { channelId: '555' };
  storage._botPool = {
    acquireEntry: async () => botEntry,
    acquirePrimaryEntry: () => primaryEntry,
    releaseEntry() {},
    disableBot() {},
  };
  storage._botSessionManager = {
    getOrCreateSession: async () => ({}),
    resolvePeerForBot: async () => ({ channelId: '555' }),
  };
  storage._tryParallelUpload = async () => null;

  await assert.rejects(
    storage.uploadFile(file, 'part.bin', '', undefined, undefined, undefined, undefined, randomId),
    /ECONNRESET/,
  );
  assert.equal(botCalls, 1);
  assert.equal(capturedRandomId, randomId);
  assert.equal(primaryCalls, 0, 'resultado ambíguo não pode migrar para outra conta');
});


test('rejeicao explicita do bot persiste primary antes do fallback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-owner-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'part.bin');
  fs.writeFileSync(file, Buffer.alloc(128, 7));

  const owners = [];
  let botCalls = 0;
  let primaryCalls = 0;
  const botEntry = {
    id: 'bot-1', name: 'Bot 1', token: 'token', isPrimary: false,
    pool: { laneCount: 2, run: (task) => task(), notifySuccess() {}, notifyFlood() {} },
    client: {
      sendFile: async () => {
        botCalls++;
        throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), { errorMessage: 'CHAT_ADMIN_REQUIRED' });
      },
    },
  };
  let fallbackCalls = 0;
  let botDisabled = false;
  const fallbackEntry = {
    id: 'bot-2', name: 'Bot 2', token: 'token-2', isPrimary: false,
    pool: { laneCount: 2, run: (task) => task(), notifySuccess() {}, notifyFlood() {} },
    client: { sendFile: async (_peer, options) => { fallbackCalls++; return { id: 200, randomId: options.randomId }; } },
  };
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 2, run: (task) => task(), notifySuccess() {}, notifyFlood() {} },
    client: { sendFile: async (_peer, options) => { primaryCalls++; return { id: 100, randomId: options.randomId }; } },
  };
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage.peer = { channelId: '555' };
  storage._botPool = {
    acquireEntry: async (preferredOwnerId) => {
      assert.equal(preferredOwnerId, undefined);
      return botDisabled ? fallbackEntry : botEntry;
    },
    acquirePrimaryEntry: () => primaryEntry,
    releaseEntry() {},
    disableBot: () => { botDisabled = true; },
  };
  storage._botSessionManager = {
    getOrCreateSession: async () => ({}),
    resolvePeerForBot: async () => ({ channelId: '555' }),
  };
  storage._tryParallelUpload = async () => null;

  const result = await storage.uploadFile(
    file, 'part.bin', '', undefined, undefined, undefined, undefined,
    '1234567890123456789', undefined, async (ownerId) => { owners.push(ownerId); },
  );

  assert.equal(result.msgId, 200);
  assert.equal(botCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.equal(primaryCalls, 0);
  assert.deepEqual(owners, ['bot-1', 'bot-2'], 'owner migration must be persisted before SendMedia on the replacement bot');
});
