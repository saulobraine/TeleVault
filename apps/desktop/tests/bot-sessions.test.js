'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TelegramStorage } = require('../src/telegram');
const { Api } = require('telegram');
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
    uploadFile: async () => ({ size: 1024 }),
    invoke: async (request) => { if (request?.className === 'messages.SendMedia') primarySends.push(request.message); return {}; },
    getResponseMessage: async () => ({ id: 777 }),
    disconnect: async () => {},
  };
  storage.client = primaryClient;
  storage.peer = { channelId: 123, accessHash: 456 };

  const bot1Client = {
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    getInputEntity: async (p) => p,
    uploadFile: async () => ({ size: 1024 }),
    invoke: async () => {
      const err = new Error('CHAT_ADMIN_REQUIRED');
      err.errorMessage = 'CHAT_ADMIN_REQUIRED';
      throw err;
    },
    getResponseMessage: async () => ({ id: 777 }),
    disconnect: async () => {},
  };
  const bot2Sends = [];
  const bot2Client = {
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    getInputEntity: async (p) => p,
    uploadFile: async () => ({ size: 1024 }),
    invoke: async (request) => { if (request?.className === 'messages.SendMedia') bot2Sends.push(request.message); return {}; },
    getResponseMessage: async () => ({ id: 888 }),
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


test('BotPool readquire owner persistido por ID e falha fechado para ID inexistente', async () => {
  const fakePool = { laneCount: 1, notifySuccess() {}, notifyFlood() {} };
  const pool = new BotPool({
    primaryPool: fakePool,
    bots: [{ id: 'bot-stable', name: 'Bot Stable', token: '123:ABC' }],
    createBotPool: () => fakePool,
  });
  const owner = await pool.acquireEntryById('bot-stable');
  assert.equal(owner.id, 'bot-stable');
  assert.equal(owner.inFlight, 1);
  pool.releaseEntry(owner);
  assert.equal(owner.inFlight, 0);
  await assert.rejects(() => pool.acquireEntryById('removed-bot'), /owner is unavailable/);
});

test('BotPool distribui round-robin + least-inFlight entre [Bot 1, Bot 2, Principal] e releaseEntry decrementa em erro', async () => {
  const fakePool = { laneCount: 2, notifySuccess() {}, notifyFlood() {}, acquire: async () => ({ index: 0 }), release() {}, sender: async () => ({ send: async () => true }) };
  const pool = new BotPool({
    primaryPool: fakePool,
    bots: [
      { id: 'bot-1', name: 'Bot 1', token: '111:AAA' },
      { id: 'bot-2', name: 'Bot 2', token: '222:BBB' },
    ],
    createBotPool: () => fakePool,
    log: () => {},
  });

  // With equal inFlight=0, round-robin distributes across Bot 1, Bot 2, Principal
  const first = await pool.acquireEntry();
  const second = await pool.acquireEntry();
  const third = await pool.acquireEntry();
  assert.deepEqual([first.id, second.id, third.id], ['bot-1', 'bot-2', 'primary']);
  assert.equal(first.inFlight, 1);
  assert.equal(second.inFlight, 1);
  assert.equal(third.inFlight, 1);

  // Release bot-2 only -> least-inFlight must pick bot-2 next
  pool.releaseEntry(second);
  assert.equal(second.inFlight, 0);
  const fourth = await pool.acquireEntry();
  assert.equal(fourth.id, 'bot-2');

  pool.releaseEntry(first);
  pool.releaseEntry(third);
  pool.releaseEntry(fourth);
  // Extra release must never go negative
  pool.releaseEntry(first);
  assert.equal(first.inFlight, 0);
});

test('resolvePeerForBot nao reutiliza primaryPeer.accessHash, resolve via GetDifference/GetChannels e CHANNEL_INVALID faz fallback para Principal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bot-peer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localFile = path.join(dir, 'video.bin');
  fs.writeFileSync(localFile, Buffer.alloc(1024, 9));

  const primaryAccessHash = BigInt('999999999999');
  const botOwnAccessHash = BigInt('123456789012');
  const primaryPeer = new Api.InputPeerChannel({ channelId: 555000, accessHash: primaryAccessHash });

  const getInputEntityArgs = [];
  const botClient = {
    getInputEntity: async (arg) => {
      getInputEntityArgs.push(arg);
      throw new Error('Could not find the input entity');
    },
    invoke: async (req) => {
      if (req && req.className === 'updates.GetDifference') {
        return {
          chats: [{ id: 555000, accessHash: botOwnAccessHash }],
        };
      }
      return { chats: [] };
    },
    disconnect: async () => {},
  };

  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => ({ uploadLanes: 1, minIntervalMs: 0, startIntervalMs: 0, maxIntervalMs: 10, floodIntervalMs: 10, floodMarginMs: 10, jitterMs: 0, cooldownMs: 10, increaseFactor: 2, decayFactor: 0.85, decayEvery: 6 }),
    log: () => {},
    createSession: async () => ({ client: botClient, pool: {} }),
  });

  const session = await manager.getOrCreateSession({ id: 'bot-1', name: 'Bot 1', token: '111:AAA' });
  const resolved = await manager.resolvePeerForBot(session, primaryPeer);
  assert.equal(getInputEntityArgs.some((a) => a && a.accessHash === primaryAccessHash), false, 'nunca pode passar primaryPeer.accessHash para getInputEntity');
  assert.equal(String(resolved.channelId), '555000');
  assert.equal(String(resolved.accessHash), String(botOwnAccessHash));

  // Verify CHANNEL_INVALID triggers disableBot + fallback to Principal without failing uploadFile
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  const primarySends = [];
  storage.client = {
    session: { dcId: 1 },
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    uploadFile: async () => ({ size: 1024 }),
    invoke: async (request) => { if (request?.className === 'messages.SendMedia') primarySends.push(request.message); return {}; },
    getResponseMessage: async () => ({ id: 901 }),
    disconnect: async () => {},
  };
  storage.peer = primaryPeer;

  const invalidBotClient = {
    isUserAuthorized: async () => true,
    getSender: async () => ({ send: async () => true }),
    getInputEntity: async () => { throw new Error('miss'); },
    uploadFile: async () => ({ size: 1024 }),
    invoke: async (request) => {
      if (request && request.className === 'messages.SendMedia') {
        const err = new Error('400: CHANNEL_INVALID');
        err.errorMessage = 'CHANNEL_INVALID';
        throw err;
      }
      return { chats: [{ id: 555000, accessHash: botOwnAccessHash }] };
    },
    getResponseMessage: async () => ({ id: 901 }),
    disconnect: async () => {},
  };

  storage._botSessionManager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => storage.tuning,
    log: storage.log,
    createSession: async () => ({
      client: invalidBotClient,
      pool: new MediaDcConnectionPool({ client: invalidBotClient, dcId: 1, mainDcId: 1, lanes: 1, minIntervalMs: 0, startIntervalMs: 0, maxIntervalMs: 10, jitterMs: 0, log: () => {} }),
    }),
  });
  storage.setBots([{ id: 'bot-inv', name: 'Bot Invalido', token: '999:ZZZ' }]);

  const res = await storage.uploadFile(localFile, 'video.bin', 'cap-inv');
  assert.equal(res.msgId, 901);
  assert.deepEqual(primarySends, ['cap-inv']);
  const botEntry = storage._botPool.entries().find((e) => e.id === 'bot-inv');
  assert.equal(botEntry.isDisabled, true);
  assert.equal(botEntry.inFlight, 0);
  assert.equal(storage._botPool.primaryEntry().inFlight, 0);
});
