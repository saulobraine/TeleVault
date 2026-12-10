'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Api } = require('telegram');

const { IndexStore } = require('../src/index-store');
const {
  parseCliArgs,
  parseMasterKey,
  loadMigrationConfig,
  migrateTtlMessages,
  exitElectronIfActive,
} = require('../scripts/migrate-ttl-messages');

async function createTempIndex(nodesInit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ttl-migrate-'));
  const indexPath = path.join(dir, 'indice.json');
  const store = new IndexStore(indexPath);
  for (const item of nodesInit) {
    store.putFile(item.path, {
      size: item.size,
      parts: item.parts,
      fileId: item.fileId,
      wrappedKey: item.wrappedKey,
    });
  }
  await store.saveNow();
  return { dir, indexPath, store };
}

function createFakeMigrationClient({ messagesById, forwardReturnsTtl = 0, floodOnce = false } = {}) {
  const calls = [];
  let nextForwardId = 9000;
  let didFlood = false;

  return {
    calls,
    async invoke(req) {
      calls.push(req);
      if (floodOnce && !didFlood && req instanceof Api.messages.ForwardMessages) {
        didFlood = true;
        throw Object.assign(new Error('FLOOD_WAIT_0'), { errorMessage: 'FLOOD_WAIT_0', seconds: 0 });
      }
      if (req instanceof Api.channels.GetMessages) {
        const msgs = req.id.map((id) => messagesById.get(id) || { id, ttlPeriod: 0 });
        return { messages: msgs };
      }
      if (req instanceof Api.messages.ForwardMessages) {
        const newId = ++nextForwardId;
        return {
          updates: [
            {
              message: {
                id: newId,
                ttlPeriod: forwardReturnsTtl,
              },
            },
          ],
        };
      }
      if (req instanceof Api.channels.DeleteMessages) {
        return { ptsCount: req.id.length };
      }
      return {};
    },
  };
}

test('parseCliArgs exige --confirm-app-closed quando --apply e usado', () => {
  const dry = parseCliArgs([]);
  assert.equal(dry.apply, false);
  assert.equal(dry.dryRun, true);

  assert.throws(
    () => parseCliArgs(['--apply']),
    /confirm-app-closed/i
  );

  const validApply = parseCliArgs(['--apply', '--confirm-app-closed', '--delete-old']);
  assert.equal(validApply.apply, true);
  assert.equal(validApply.dryRun, false);
  assert.equal(validApply.confirmAppClosed, true);
  assert.equal(validApply.deleteOld, true);
});

test('migrateTtlMessages em --dry-run nao envia mensagens nem altera indice.json', async () => {
  const { dir, indexPath, store } = await createTempIndex([
    {
      path: '/doc.bin',
      size: 1024,
      fileId: 'file-1',
      wrappedKey: { iv: 'aa', tag: 'bb', ct: 'cc' },
      parts: [{ msgId: 101, size: 1024, encSize: 1052 }],
    },
  ]);
  const beforeRaw = fs.readFileSync(indexPath, 'utf8');
  const client = createFakeMigrationClient({
    messagesById: new Map([[101, { id: 101, date: 1700000000, ttlPeriod: 604800 }]]),
  });
  let backupCalled = false;

  try {
    const report = await migrateTtlMessages({
      client,
      index: store,
      mainChannel: { type: 'channel', id: '100', hash: '200' },
      apply: false,
      confirmAppClosed: false,
      deleteOld: false,
      backupIndexFn: async () => { backupCalled = true; return 1; },
      sleepFn: async () => {},
      log: () => {},
    });

    assert.equal(report.dryRun, true);
    assert.equal(report.expiringCount, 1);
    assert.equal(report.migratedCount, 0);
    assert.equal(backupCalled, false);
    assert.equal(client.calls.filter((c) => c instanceof Api.messages.ForwardMessages).length, 0);
    assert.equal(client.calls.filter((c) => c instanceof Api.channels.DeleteMessages).length, 0);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), beforeRaw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrateTtlMessages pula mensagens com ttlPeriod === 0 ou undefined', async () => {
  const { dir, store } = await createTempIndex([
    {
      path: '/clean.bin',
      size: 2048,
      fileId: 'file-clean',
      wrappedKey: { iv: '11', tag: '22', ct: '33' },
      parts: [
        { msgId: 201, size: 1024, encSize: 1052 },
        { msgId: 202, size: 1024, encSize: 1052 },
      ],
    },
  ]);
  const client = createFakeMigrationClient({
    messagesById: new Map([
      [201, { id: 201, date: 1700000000, ttlPeriod: 0 }],
      [202, { id: 202, date: 1700000000 }],
    ]),
  });
  let backupCalled = false;

  try {
    const report = await migrateTtlMessages({
      client,
      index: store,
      mainChannel: { type: 'channel', id: '100', hash: '200' },
      apply: true,
      confirmAppClosed: true,
      deleteOld: true,
      backupIndexFn: async () => { backupCalled = true; return 1; },
      sleepFn: async () => {},
      log: () => {},
    });

    assert.equal(report.expiringCount, 0);
    assert.equal(report.migratedCount, 0);
    assert.equal(report.skippedCount, 2);
    assert.equal(backupCalled, false);
    assert.equal(client.calls.filter((c) => c instanceof Api.messages.ForwardMessages).length, 0);
    assert.equal(store.get('/clean.bin').parts[0].msgId, 201);
    assert.equal(store.get('/clean.bin').parts[1].msgId, 202);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrateTtlMessages clona server-side, preserva fileId/wrappedKey, faz backup antes de deletar antigas', async () => {
  const wrappedKey = { iv: 'aa', tag: 'bb', ct: 'cc' };
  const { dir, indexPath, store } = await createTempIndex([
    {
      path: '/secret.bin',
      size: 2048,
      fileId: 'fid-keep',
      wrappedKey,
      parts: [
        { msgId: 301, size: 1024, encSize: 1052 },
        { msgId: 302, size: 1024, encSize: 1052, chat: { type: 'channel', id: '555', hash: '666' } },
      ],
    },
  ]);

  const events = [];
  const client = createFakeMigrationClient({
    messagesById: new Map([
      [301, { id: 301, date: 1700000000, ttlPeriod: 604800 }],
      [302, { id: 302, date: 1700000000, ttlPeriod: 86400 }],
    ]),
    floodOnce: true,
  });

  const origInvoke = client.invoke.bind(client);
  client.invoke = async (req) => {
    if (req instanceof Api.channels.DeleteMessages) {
      events.push(`delete:${req.id.join(',')}`);
    }
    return origInvoke(req);
  };

  try {
    const report = await migrateTtlMessages({
      client,
      index: store,
      mainChannel: { type: 'channel', id: '100', hash: '200' },
      apply: true,
      confirmAppClosed: true,
      deleteOld: true,
      backupIndexFn: async (json) => {
        events.push(`backup:rev=${json.rev}`);
        return 9999;
      },
      sleepFn: async () => { events.push('sleep'); },
      log: () => {},
    });

    assert.equal(report.expiringCount, 2);
    assert.equal(report.migratedCount, 2);
    assert.equal(report.deletedCount, 2);

    const node = store.get('/secret.bin');
    assert.equal(node.fileId, 'fid-keep');
    assert.deepEqual(node.wrappedKey, wrappedKey);
    assert.equal(node.parts[0].msgId, 9001);
    assert.equal(node.parts[1].msgId, 9002);
    assert.deepEqual(node.parts[1].chat, { type: 'channel', id: '555', hash: '666' });

    const persisted = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const persistedNode = persisted.nodes.find((n) => n.path === '/secret.bin');
    assert.equal(persistedNode.parts[0].msgId, 9001);
    assert.equal(persistedNode.parts[1].msgId, 9002);

    const backupIdx = events.findIndex((e) => e.startsWith('backup:'));
    const deleteIndices = events
      .map((e, i) => (e.startsWith('delete:') ? i : -1))
      .filter((i) => i >= 0);
    assert.ok(backupIdx >= 0);
    assert.equal(deleteIndices.length, 2);
    for (const di of deleteIndices) {
      assert.ok(di > backupIdx, 'deleteMessages deve rodar somente APOS backupIndex');
    }
    assert.ok(events.includes('sleep'), 'deve fazer backoff em FLOOD_WAIT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrateTtlMessages em --apply sem confirmAppClosed lanca erro de seguranca', async () => {
  const { dir, store } = await createTempIndex([]);
  const client = createFakeMigrationClient({ messagesById: new Map() });
  try {
    await assert.rejects(
      () => migrateTtlMessages({
        client,
        index: store,
        mainChannel: { type: 'channel', id: '100', hash: '200' },
        apply: true,
        confirmAppClosed: false,
        deleteOld: false,
        backupIndexFn: async () => 1,
        sleepFn: async () => {},
        log: () => {},
      }),
      /confirm-app-closed/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadMigrationConfig usa app.whenReady + loadConfig no Electron e converte masterKey base64/hex para Buffer', async () => {
  const events = [];
  const rawKey = Buffer.alloc(32, 0xab);
  const loadedB64 = await loadMigrationConfig('C:\\fake\\config.json', {
    isElectron: true,
    whenReady: async () => { events.push('whenReady'); },
    loadElectronConfig: (cfgPath) => {
      events.push(`loadConfig:${cfgPath}`);
      return {
        file: cfgPath,
        data: {
          apiId: 98765,
          apiHash: 'dec-api-hash',
          session: 'dec-session-str',
          masterKey: rawKey.toString('base64'),
          channel: { id: '111', hash: '222' },
        },
      };
    },
    env: {},
  });

  assert.deepEqual(events, ['whenReady', 'loadConfig:C:\\fake\\config.json']);
  assert.equal(loadedB64.apiId, 98765);
  assert.equal(loadedB64.apiHash, 'dec-api-hash');
  assert.equal(loadedB64.session, 'dec-session-str');
  assert.deepEqual(loadedB64.channel, { id: '111', hash: '222' });
  assert.ok(Buffer.isBuffer(loadedB64.masterKey));
  assert.equal(loadedB64.masterKey.compare(rawKey), 0);

  const hexBuf = parseMasterKey(rawKey.toString('hex'));
  assert.ok(Buffer.isBuffer(hexBuf));
  assert.equal(hexBuf.compare(rawKey), 0);

  const loadedNode = await loadMigrationConfig('C:\\fake\\plain.json', {
    isElectron: false,
    readPlainFile: () => ({
      apiId: 123,
      channel: { id: '333', hash: '444' },
    }),
    env: {
      TELEVAULT_API_HASH: 'env-hash',
      TELEVAULT_SESSION: 'env-session',
    },
  });
  assert.equal(loadedNode.apiId, 123);
  assert.equal(loadedNode.apiHash, 'env-hash');
  assert.equal(loadedNode.session, 'env-session');
  assert.equal(loadedNode.masterKey, null);
});

test('loadMigrationConfig define app.setName(TeleVault) e app.setPath(userData) antes de whenReady e exitElectronIfActive usa app.exit', async () => {
  const order = [];
  const electronApp = {
    getPath: (name) => (name === 'appData' ? 'C:\\Users\\test\\AppData\\Roaming' : ''),
    setName: (name) => { order.push(`setName:${name}`); },
    setPath: (name, value) => { order.push(`setPath:${name}:${value}`); },
    whenReady: async () => { order.push('whenReady'); },
    exit: (code) => { order.push(`exit:${code}`); },
  };

  await loadMigrationConfig('C:\\fake\\config.json', {
    isElectron: true,
    electronApp,
    loadElectronConfig: (cfgPath) => {
      order.push(`loadConfig:${cfgPath}`);
      return {
        file: cfgPath,
        data: { apiId: 1, apiHash: 'h', session: 's', channel: { id: '1' } },
      };
    },
  });

  assert.deepEqual(order, [
    'setName:TeleVault',
    `setPath:userData:${path.join('C:\\Users\\test\\AppData\\Roaming', 'TeleVault')}`,
    'whenReady',
    'loadConfig:C:\\fake\\config.json',
  ]);

  const customOrder = [];
  await loadMigrationConfig('C:\\custom\\config.json', {
    isElectron: true,
    userDataDir: 'C:\\custom\\TeleVaultData',
    electronApp: {
      ...electronApp,
      setName: (name) => { customOrder.push(`setName:${name}`); },
      setPath: (name, value) => { customOrder.push(`setPath:${name}:${value}`); },
      whenReady: async () => { customOrder.push('whenReady'); },
    },
    loadElectronConfig: () => ({ file: 'x', data: { apiId: 1, apiHash: 'h', session: 's', channel: { id: '1' } } }),
  });
  assert.deepEqual(customOrder, [
    'setName:TeleVault',
    'setPath:userData:C:\\custom\\TeleVaultData',
    'whenReady',
  ]);

  exitElectronIfActive(0, { isElectron: true, electronApp });
  exitElectronIfActive(1, { isElectron: true, electronApp });
  assert.ok(order.includes('exit:0'));
  assert.ok(order.includes('exit:1'));
});
