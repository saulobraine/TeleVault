'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { TelegramStorage } = require('../src/telegram');
const { BotSessionManager } = require('../src/telegram/bot-sessions');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { Api } = require('telegram');

function messageFor(token) {
  return {
    id: 77,
    media: {
      document: {
        id: BigInt(token.length + 100),
        accessHash: BigInt(token.length + 200),
        fileReference: Buffer.from(token),
        dcId: 2,
      },
    },
  };
}

function makeClient(token, starts, options = {}) {
  const active = options.activeByToken;
  let flooded = false;
  return {
    session: { dcId: 1, save: () => `session-${token}` },
    getSender: async () => ({ send: async () => ({}) }),
    getInputEntity: async () => {
      if (options.noAccess) throw new Error('CHANNEL_PRIVATE');
      return new Api.InputPeerChannel({ channelId: 123, accessHash: BigInt(token.length + 500) });
    },
    getMessages: async () => [messageFor(token)],
    invoke: async () => ({ chats: [] }),
    invokeWithSender: async (_request) => {
      if (options.cdnRedirect && _request.className === 'upload.GetFile') return options.cdnRedirect;
      if (options.cdnRedirect && _request.className === 'upload.GetCdnFile') {
        options.cdnCalls?.push(token);
        return { bytes: options.cdnEncrypted };
      }
      starts.push(token);
      if (options.floodFirst && !flooded) {
        flooded = true;
        throw Object.assign(new Error('FLOOD_WAIT_10'), { seconds: 10, code: '420' });
      }
      if (active) {
        active.total += 1;
        active.maxTotal = Math.max(active.maxTotal, active.total);
        active.current[token] = (active.current[token] || 0) + 1;
        active.max[token] = Math.max(active.max[token] || 0, active.current[token]);
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (active) {
        active.current[token] -= 1;
        active.total -= 1;
      }
      const marker = Math.floor(Number(_request?.offset?.toString?.() || 0) / (1024 * 1024)) + 1;
      const totalSize = options.totalSize || 2048;
      const requestedBytes = options.chunkBytes || 1024 * 1024;
      const offset = Number(_request?.offset?.toString?.() || 0);
      return { bytes: Buffer.alloc(Math.min(requestedBytes, Math.max(0, totalSize - offset)), marker) };
    },
    disconnect: async () => {},
    sendFile: async () => ({ id: 1 }),
    uploadFile: async () => ({}),
    getResponseMessage: async () => ({ id: 1 }),
  };
}

function makeStorage(tokens, options = {}) {
  const starts = [];
  const cdnCalls = [];
  const activeByToken = { current: {}, max: {}, total: 0, maxTotal: 0 };
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'hash', session: '', log: () => {} });
  storage.client = makeClient('primary', starts, { activeByToken, chunkBytes: options.chunkBytes, totalSize: options.totalSize });
  storage.tuning = { ...storage.tuning, readParallelism: 4, downloadChunksPerBot: options.perBot ?? 2 };
  storage._botSessionManager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => storage.tuning,
    log: () => {},
    createSession: async (token) => {
      const client = makeClient(token, starts, { noAccess: options.noAccess, floodFirst: options.floodFirst && token === 'token-A', activeByToken, chunkBytes: options.chunkBytes, totalSize: options.totalSize, cdnRedirect: options.cdnRedirect, cdnEncrypted: options.cdnEncrypted, cdnCalls });
      const pool = new MediaDcConnectionPool({
        client,
        lanes: 2,
        minIntervalMs: 0,
        startIntervalMs: 0,
        maxIntervalMs: 10,
        floodIntervalMs: 10,
        floodMarginMs: 0,
        jitterMs: 0,
        cooldownMs: 10,
        log: () => {},
      });
      return { client, pool };
    },
  });
  storage.setBots(tokens.map((token, index) => ({ id: `bot-${index + 1}`, name: `Bot ${index + 1}`, token })));
  return { storage, starts, activeByToken, cdnCalls };
}

const part = {
  chat: { type: 'channel', id: '123', hash: '999' },
  msgId: 77,
  size: 2048,
};

test('readRange distribui chunks reais e entrega os buffers na ordem correta', async () => {
  const { storage, starts } = makeStorage(['token-A', 'token-B'], { chunkBytes: 1024 * 1024, totalSize: 4 * 1024 * 1024 });
  const target = { ...part, size: 4 * 1024 * 1024 };
  const received = [];
  for await (const chunk of storage.readRange(target, 0, target.size - 1)) received.push(chunk);
  assert.equal(received.length, 4);
  assert.deepEqual(received.map((chunk) => chunk[0]), [1, 2, 3, 4]);
  assert.ok(starts.includes('token-A'));
  assert.ok(starts.includes('token-B'));
  await storage.disconnect();
});

test('ranges concorrentes compartilham o mesmo chunk em voo sem duplicar GetFile', async () => {
  const { storage, starts } = makeStorage(['token-A', 'token-B']);
  const [a, b] = await Promise.all([
    storage._trecho(part, 0, {}, false),
    storage._trecho(part, 0, {}, false),
  ]);
  assert.deepEqual(a, b);
  assert.equal(starts.length, 1);
  await storage.disconnect();
});

test('chunks do mesmo arquivo são baixados simultaneamente por sessões de bots diferentes', async () => {
  const { storage, starts, activeByToken } = makeStorage(['token-A', 'token-B']);
  const [a, b] = await Promise.all([
    storage._getChunk(part, 0, {}),
    storage._getChunk(part, 1024, {}),
  ]);
  assert.equal(a.length, 2048);
  assert.equal(b.length, 1024);
  assert.equal(new Set(starts).size, 2, `esperava dois owners distintos; observados: ${starts.join(', ')}`);
  assert.ok(starts.includes('token-A'));
  assert.ok(starts.includes('token-B'));
  assert.ok(activeByToken.maxTotal >= 2, 'duas sessões devem executar GetFile ao mesmo tempo');
  await storage.disconnect();
});

test('GetCdnFile usa a mesma sessão do bot que recebeu o GetFile e descriptografa os bytes', async () => {
  const key = Buffer.alloc(32, 3);
  const iv = Buffer.alloc(16, 7);
  const plain = Buffer.alloc(1024, 0x5a);
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const redirect = { dcId: 4, fileToken: Buffer.from('cdn-token'), encryptionKey: key, encryptionIv: iv };
  const { storage, cdnCalls } = makeStorage(['token-A'], { cdnRedirect: redirect, cdnEncrypted: encrypted });
  const result = await storage._getChunk({ ...part, size: 1024 }, 0, {});
  assert.deepEqual(result, plain);
  assert.deepEqual(cdnCalls, ['token-A']);
  await storage.disconnect();
});

test('bot sem acesso ao canal é removido da rotação e a leitura continua pela conta principal', async () => {
  const { storage, starts } = makeStorage(['token-no-access'], { noAccess: true });
  const buf = await storage._getChunk(part, 0, {});
  assert.equal(buf.length, 2048);
  assert.equal(storage._botPool.entries().find((entry) => entry.id === 'bot-1').isDisabled, true);
  assert.ok(starts.includes('primary'));
  await storage.disconnect();
});

test('FLOOD_WAIT de um bot isola o cooldown e o chunk é retomado por outro bot', async () => {
  const { storage, starts } = makeStorage(['token-A', 'token-B'], { floodFirst: true });
  const buf = await storage._getChunk(part, 0, {});
  assert.equal(buf.length, 2048);
  assert.deepEqual(starts.slice(0, 2), ['token-A', 'token-B']);
  assert.ok(storage._botPool.entries().find((entry) => entry.id === 'bot-1').rateLimitedUntil > Date.now());
  await storage.disconnect();
});

test('capacidade por bot impede atribuir mais chunks simultâneos que o limite configurado', async () => {
  const { storage, starts, activeByToken } = makeStorage(['token-A', 'token-B'], { perBot: 1 });
  await Promise.all([
    storage._getChunk(part, 0, {}),
    storage._getChunk(part, 1024, {}),
    storage._getChunk(part, 2048, {}),
    storage._getChunk(part, 3072, {}),
  ]);
  assert.ok(Object.values(activeByToken.max).every((count) => count <= 1), `limite de um chunk por bot excedido: ${JSON.stringify(activeByToken.max)}`);
  await storage.disconnect();
});
