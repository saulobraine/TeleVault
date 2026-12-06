'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('telegram');

const { ensureNoAutoDelete } = require('../src/telegram/channel-ttl');
const { TelegramStorage } = require('../src/telegram');

function createFakeTtlClient({ ttlPeriod = 0, setHistoryTtlError = null, getFullChannelError = null } = {}) {
  const calls = [];
  return {
    calls,
    async invoke(req) {
      calls.push(req);
      if (req instanceof Api.channels.GetFullChannel) {
        if (getFullChannelError) throw getFullChannelError;
        return { fullChat: { ttlPeriod } };
      }
      if (req instanceof Api.messages.SetHistoryTTL) {
        if (setHistoryTtlError) throw setHistoryTtlError;
        return { updates: [] };
      }
      return {};
    },
  };
}

test('ensureNoAutoDelete desativa auto-exclusao quando ttlPeriod = 604800', async () => {
  const peer = new Api.InputPeerChannel({ channelId: 123n, accessHash: 456n });
  const client = createFakeTtlClient({ ttlPeriod: 604800 });
  const logs = [];

  const result = await ensureNoAutoDelete(client, peer, (...args) => logs.push(args.join(' ')));

  const setCalls = client.calls.filter((c) => c instanceof Api.messages.SetHistoryTTL);
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].peer, peer);
  assert.equal(setCalls[0].period, 0);
  assert.equal(result.disabled, true);
  assert.equal(result.ttlPeriod, 0);
  assert.equal(result.warning, null);
});

test('ensureNoAutoDelete chama SetHistoryTTL(period=0) em canal novo mesmo com ttlPeriod = 0', async () => {
  const peer = new Api.InputPeerChannel({ channelId: 222n, accessHash: 333n });
  const client = createFakeTtlClient({ ttlPeriod: 0 });
  const logs = [];

  const result = await ensureNoAutoDelete(client, peer, (...args) => logs.push(args.join(' ')), { isNew: true });

  const setCalls = client.calls.filter((c) => c instanceof Api.messages.SetHistoryTTL);
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].peer, peer);
  assert.equal(setCalls[0].period, 0);
  assert.equal(result.disabled, true);
  assert.equal(result.warning, null);
});

test('ensureNoAutoDelete mantem OK sem chamar SetHistoryTTL quando ttlPeriod = 0 em canal existente', async () => {
  const peer = new Api.InputPeerChannel({ channelId: 777n, accessHash: 888n });
  const client = createFakeTtlClient({ ttlPeriod: 0 });
  const logs = [];

  const result = await ensureNoAutoDelete(client, peer, (...args) => logs.push(args.join(' ')));

  const setCalls = client.calls.filter((c) => c instanceof Api.messages.SetHistoryTTL);
  assert.equal(setCalls.length, 0);
  assert.equal(result.disabled, false);
  assert.equal(result.ttlPeriod, 0);
  assert.equal(result.warning, null);
  assert.equal(logs.length, 0);
});

test('ensureNoAutoDelete nao derruba conexao e emite alerta PT-BR quando SetHistoryTTL falha', async () => {
  const peer = new Api.InputPeerChannel({ channelId: 999n, accessHash: 111n });
  const permErr = Object.assign(new Error('CHAT_ADMIN_REQUIRED'), { errorMessage: 'CHAT_ADMIN_REQUIRED' });
  const client = createFakeTtlClient({ ttlPeriod: 604800, setHistoryTtlError: permErr });
  const logs = [];
  const warnings = [];

  const result = await ensureNoAutoDelete(
    client,
    peer,
    (...args) => logs.push(args.join(' ')),
    { onAutoDeleteWarning: (w) => warnings.push(w) }
  );

  assert.equal(result.disabled, false);
  assert.equal(result.ttlPeriod, 604800);
  assert.ok(result.warning && result.warning.includes('604800'));
  assert.match(result.warning, /auto-exclus[aã]o|perda/i);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].ttlPeriod, 604800);
  assert.ok(logs.some((line) => line.includes('604800')));
});

test('TelegramStorage.ensureChannel chama SetHistoryTTL(period=0) ao abrir canal salvo com ttlPeriod > 0', async () => {
  const logs = [];
  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    log: (...args) => logs.push(args.join(' ')),
  });

  const invoked = [];
  storage.client = {
    session: { dcId: 1, save: () => '' },
    setLogLevel() {},
    async invoke(req) {
      invoked.push(req);
      if (req instanceof Api.channels.GetChannels) {
        return { chats: [new Api.Channel({ id: 55n, title: 'TeleVault', photo: new Api.ChatPhotoEmpty(), date: 0, accessHash: 77n })] };
      }
      if (req instanceof Api.channels.GetFullChannel) {
        return { fullChat: { ttlPeriod: 604800 } };
      }
      if (req instanceof Api.messages.SetHistoryTTL) {
        return { updates: [] };
      }
      return {};
    },
  };

  const ensured = await storage.ensureChannel({ id: '55', hash: '77', title: 'TeleVault' });
  assert.equal(ensured.id, '55');
  const setCalls = invoked.filter((c) => c instanceof Api.messages.SetHistoryTTL);
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].period, 0);
});

test('TelegramStorage.createChannel chama SetHistoryTTL(period=0) ao criar canal de pasta', async () => {
  const logs = [];
  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    log: (...args) => logs.push(args.join(' ')),
  });

  const invoked = [];
  storage.client = {
    session: { dcId: 1, save: () => '' },
    setLogLevel() {},
    async invoke(req) {
      invoked.push(req);
      if (req instanceof Api.channels.CreateChannel) {
        return {
          chats: [new Api.Channel({ id: 88n, title: 'Fotos', photo: new Api.ChatPhotoEmpty(), date: 0, accessHash: 99n })],
        };
      }
      if (req instanceof Api.channels.GetFullChannel) {
        return { fullChat: { ttlPeriod: 0 } };
      }
      if (req instanceof Api.messages.SetHistoryTTL) {
        return { updates: [] };
      }
      return {};
    },
  };

  const created = await storage.createChannel('Fotos');
  assert.equal(created.id, '88');
  const setCalls = invoked.filter((c) => c instanceof Api.messages.SetHistoryTTL);
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].period, 0);
});
