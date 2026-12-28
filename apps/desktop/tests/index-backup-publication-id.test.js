'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const bigInt = require('big-integer');
const { Api } = require('telegram');
const { TelegramStorage } = require('../src/telegram');

test('_uploadAndPinIndex derives a stable publication randomId from peer, prior message and payload', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-index-pub-'));
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  storage.peer = new Api.InputPeerChannel({ channelId: bigInt('42'), accessHash: bigInt('99') });
  storage.client.invoke = async () => ({});
  storage.deleteMessages = async () => {};
  const randomIds = [];
  const ownerIds = [];
  storage.uploadFile = async (...args) => {
    randomIds.push(args[7]);
    ownerIds.push(args[8]);
    return { msgId: 100, size: 1 };
  };

  const files = [
    ['same-a.bin', 'same payload'],
    ['same-b.bin', 'same payload'],
    ['changed.bin', 'changed payload'],
    ['new-prior.bin', 'same payload'],
  ];

  try {
    for (const [name, value] of files) {
      await fs.writeFile(path.join(dir, name), value);
    }
    await storage._uploadAndPinIndex(path.join(dir, files[0][0]), 'index.bin', 'rev 4', 50);
    await storage._uploadAndPinIndex(path.join(dir, files[1][0]), 'index.bin', 'rev 4', 50);
    await storage._uploadAndPinIndex(path.join(dir, files[2][0]), 'index.bin', 'rev 4', 50);
    await storage._uploadAndPinIndex(path.join(dir, files[3][0]), 'index.bin', 'rev 4', 51);

    assert.match(randomIds[0], /^[1-9][0-9]*$/);
    assert.deepEqual(ownerIds, ['primary', 'primary', 'primary', 'primary'], 'index backup must keep one Telegram account across retries');
    assert.equal(randomIds[0], randomIds[1], 'same retry identity must survive process recreation');
    assert.notEqual(randomIds[0], randomIds[2], 'different payload must get a new identity');
    assert.notEqual(randomIds[0], randomIds[3], 'new previous message means a new backup operation');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await storage.disconnect();
  }
});

test('backupIndex keeps the same publication identity across randomized encryption retries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-index-encrypted-pub-'));
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  storage.peer = new Api.InputPeerChannel({ channelId: bigInt('42'), accessHash: bigInt('99') });
  storage.client.invoke = async () => ({});
  storage.deleteMessages = async () => {};
  const randomIds = [];
  const encryptedHashes = [];
  storage.uploadFile = async (...args) => {
    const encrypted = await fs.readFile(args[0]);
    encryptedHashes.push(crypto.createHash('sha256').update(encrypted).digest('hex'));
    randomIds.push(args[7]);
    return { msgId: 100 + randomIds.length, size: encrypted.length };
  };

  try {
    const masterKey = Buffer.alloc(32, 7);
    await storage.backupIndex({ rev: 4, savedAt: 100, meta: {}, nodes: [] }, dir, masterKey, 50);
    await storage.backupIndex({ rev: 4, savedAt: 200, meta: {}, nodes: [] }, dir, masterKey, 50);

    assert.notEqual(encryptedHashes[0], encryptedHashes[1], 'AES-GCM deve produzir envelopes distintos por IV');
    assert.equal(randomIds[0], randomIds[1], 'logical payload + prior message must preserve SendMedia identity');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await storage.disconnect();
  }
});
