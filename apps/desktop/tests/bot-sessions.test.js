'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TelegramStorage } = require('../src/telegram');
const { BotPool } = require('../src/telegram/bot-pool');
const { BotSessionManager } = require('../src/telegram/bot-sessions');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');

test('BotSessionManager cria sessao TgClient + pool separada por bot (nunca usa this.client) e faz cleanup em disposeAll', async () => {
  const created = [];
  const disconnected = [];
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => ({
      uploadLanes: 2,
      minIntervalMs: 0,
      startIntervalMs: 0,
      maxIntervalMs: 10,
      floodIntervalMs: 10,
      floodMarginMs: 10,
      jitterMs: 0,
      cooldownMs: 10,
      increaseFactor: 2,
      decayFactor: 0.85,
      decayEvery: 6,
    }),
    log: () => {},
    createSession: async (token) => {
      const client = {
        _token: token,
        isUserAuthorized: async () => true,
        getSender: async () => ({ send: async () => true }),
        getInputEntity: async (peer) => peer,
        sendFile: async () => ({ id: 99 }),
        disconnect: async () => { disconnected.push(token); },
      };
      const pool = new MediaDcConnectionPool({
        client,
        dcId: 1,
        mainDcId: 1,
        lanes: 2,
        minIntervalMs: 0,
        startIntervalMs: 0,
        maxIntervalMs: 10,
        jitterMs: 0,
        log: () => {},
      });
      created.push({ token, client, pool });
      return { client, pool };
    },
  });

  const s1 = await manager.getOrCreateSession({ id: 'bot-1', name: 'Bot Alpha', token: '111:AAA' });
  const s2 = await manager.getOrCreateSession({ id: 'bot-2', name: 'Bot Beta', token: '222:BBB' });
  assert.notEqual(s1.client, s2.client);
  assert.notEqual(s1.pool, s2.pool);
  assert.equal(created.length, 2);

  await manager.disposeAll();
  assert.deepEqual(disconnected, ['111:AAA', '222:BBB']);
});

test('uploadFile isola FLOOD_WAIT entre bots e faz fallback seguro para conta principal em CHAT_ADMIN_REQUIRED', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bot-sess-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localFile = path.join(dir, 'doc.bin');
  fs.writeFileSync(localFile, Buffer.alloc(1024, 7));

  const logs = [];
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: (...args) => logs.push(args.join(' ')),
  });

  const primarySends = [];
  const primaryClient = {
    session: { dcId: 1 },
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    sendFile: async (_peer, opts) => {
      primarySends.push(opts.caption);
      return { id: 777 };
    },
    disconnect: async () => {},
  };
  storage.client = primaryClient;
  storage.peer = { channelId: 123, accessHash: 456 };

  const bot1Client = {
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    getInputEntity: async (p) => p,
    sendFile: async () => {
      const err = new Error('CHAT_ADMIN_REQUIRED');
      err.errorMessage = 'CHAT_ADMIN_REQUIRED';
      throw err;
    },
    disconnect: async () => {},
  };
  const bot2Sends = [];
  const bot2Client = {
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    getInputEntity: async (p) => p,
    sendFile: async (_peer, opts) => {
      bot2Sends.push(opts.caption);
      return { id: 888 };
    },
    disconnect: async () => {},
  };

  storage._botSessionManager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => storage.tuning,
    log: storage.log,
    createSession: async (token) => {
      const client = token === '111:AAA' ? bot1Client : bot2Client;
      const pool = new MediaDcConnectionPool({
        client,
        dcId: 1,
        mainDcId: 1,
        lanes: 1,
        minIntervalMs: 0,
        startIntervalMs: 0,
        maxIntervalMs: 10,
        jitterMs: 0,
        log: () => {},
      });
      return { client, pool };
    },
  });

  storage.setBots([
    { id: 'bot-1', name: 'Bot Sem Permissao', token: '111:AAA' },
    { id: 'bot-2', name: 'Bot Saudavel', token: '222:BBB' },
  ]);

  // First upload picks bot-1 -> CHAT_ADMIN_REQUIRED on sendFile -> disables bot-1 and falls back to primary!
  const res1 = await storage.uploadFile(localFile, 'doc.bin', 'cap-1');
  assert.equal(res1.msgId, 777);
  assert.deepEqual(primarySends, ['cap-1']);
  assert.ok(logs.some((l) => /Bot Sem Permissao/.test(l) && /administrador/i.test(l)));
  assert.equal(storage._botPool.entries().find((e) => e.id === 'bot-1').isDisabled, true);

  // Second upload must skip disabled bot-1 and use bot-2!
  const res2 = await storage.uploadFile(localFile, 'doc.bin', 'cap-2');
  assert.equal(res2.msgId, 888);
  assert.deepEqual(bot2Sends, ['cap-2']);

  // FLOOD_WAIT on bot-2 only cools bot-2; primary stays free
  storage._botPool.reportFlood('bot-2', 30);
  const nextSelected = storage._botPool.selectBot();
  assert.equal(nextSelected.id, 'primary');
});
