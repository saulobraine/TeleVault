'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AuthKey } = require('telegram/crypto/AuthKey');
const { StringSession } = require('telegram/sessions');

const { PersistentDcSession } = require('../src/telegram/storage');
const { TelegramStorage } = require('../src/telegram');
const {
  UploadPartCheckpointStore,
  computePrefixSha256,
  LARGE_MESSAGE_THRESHOLD_BYTES,
} = require('../src/telegram/upload-part-checkpoint');

async function makeAuthKey(fillByte) {
  const ak = new AuthKey();
  await ak.setKey(Buffer.alloc(256, fillByte));
  return ak;
}

async function makeBaseStringSession(dcId = 2, fillByte = 0x11) {
  const s = new StringSession('');
  s.setDC(dcId, '149.154.167.50', 443);
  s.authKey = await makeAuthKey(fillByte);
  return s.save();
}

test('PersistentDcSession round-trip preserva _dcKeys para multiplos DCs e compativel com StringSession', async () => {
  const baseStr = await makeBaseStringSession(2, 0x11);
  const session = new PersistentDcSession(baseStr);
  await session.load();

  const keyDc4 = await makeAuthKey(0x44);
  const keyDc5 = await makeAuthKey(0x55);
  session.setAuthKey(keyDc4, 4);
  session.setAuthKey(keyDc5, 5);

  const saved = session.save();
  assert.ok(saved.startsWith(baseStr));
  assert.ok(saved.includes('::dckeys:'));

  const restored = new PersistentDcSession(saved);
  await restored.load();

  assert.equal(restored.dcId, 2);
  assert.equal(restored.getAuthKey(2).getKey().equals(Buffer.alloc(256, 0x11)), true);
  assert.equal(restored.getAuthKey(4).getKey().equals(Buffer.alloc(256, 0x44)), true);
  assert.equal(restored.getAuthKey(5).getKey().equals(Buffer.alloc(256, 0x55)), true);
  assert.equal(restored.getAuthKey(1), undefined);
});

test('PersistentDcSession rejeita chave corrompida (comprimento != 256 ou MAC adulterado)', async () => {
  const baseStr = await makeBaseStringSession(2, 0x11);
  const session = new PersistentDcSession(baseStr);
  await session.load();

  // Tentativa de setAuthKey com comprimento invalido (!= 256 bytes) deve ser rejeitada
  const badKey = new AuthKey();
  await badKey.setKey(Buffer.alloc(128, 0x99));
  session.setAuthKey(badKey, 4);
  assert.equal(session.getAuthKey(4), undefined);

  // Serializa com chave valida e depois adultera o envelope ::dckeys:
  session.setAuthKey(await makeAuthKey(0x44), 4);
  const saved = session.save();
  const [prefix, envelope] = saved.split('::dckeys:');
  const tamperedEnvelope = envelope.slice(0, -4) + 'AAAA';
  const tampered = `${prefix}::dckeys:${tamperedEnvelope}`;

  const restored = new PersistentDcSession(tampered);
  await restored.load();
  // Sessao primaria continua integra, mas _dcKeys adulterado e descartado
  assert.equal(restored.getAuthKey(2).getKey().equals(Buffer.alloc(256, 0x11)), true);
  assert.equal(restored.getAuthKey(4), undefined);
});

test('PersistentDcSession invalidacao seletiva de dcId remove apenas o DC alvo', async () => {
  const baseStr = await makeBaseStringSession(2, 0x11);
  const session = new PersistentDcSession(baseStr);
  await session.load();
  session.setAuthKey(await makeAuthKey(0x44), 4);
  session.setAuthKey(await makeAuthKey(0x55), 5);

  const removed = session.invalidateDc(4);
  assert.equal(removed, true);
  assert.equal(session.getAuthKey(4), undefined);
  assert.equal(session.getAuthKey(5).getKey().equals(Buffer.alloc(256, 0x55)), true);
  assert.equal(session.getAuthKey(2).getKey().equals(Buffer.alloc(256, 0x11)), true);
  assert.equal(session.invalidateDc(4), false);

  const reloaded = new PersistentDcSession(session.save());
  await reloaded.load();
  assert.equal(reloaded.getAuthKey(4), undefined);
  assert.equal(reloaded.getAuthKey(5).getKey().equals(Buffer.alloc(256, 0x55)), true);
});

test('UploadPartCheckpointStore lê a fixture compartilhada de contrato v1 usada pelo Rust', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-cp-shared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new UploadPartCheckpointStore(dir);
  const fixturePath = path.resolve(__dirname, '../../../shared/telegram-upload-part-checkpoint-v1.json');
  const fixture = fs.readFileSync(fixturePath, 'utf8').trim();
  fs.writeFileSync(store.filePathFor('123456789', 'bot-42', 4), fixture, 'utf8');

  const loaded = await store.load('123456789', 'bot-42', 4);
  assert.ok(loaded);
  assert.deepEqual(loaded.completedParts, [0, 3, 7]);
  assert.equal(loaded.prefixSha256, 'a'.repeat(64));
  assert.equal(loaded.updatedAt, 1730000000000);
});

test('UploadPartCheckpointStore persiste em lotes de 16 partes ou 1s, retoma e remove ao concluir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-cp-'));
  const filePath = path.join(dir, 'big.bin');
  fs.writeFileSync(filePath, crypto.randomBytes(256 * 1024));

  let fakeNow = 1000;
  const store = new UploadPartCheckpointStore(dir, {
    flushPartInterval: 16,
    flushTimeMs: 1000,
    now: () => fakeNow,
  });

  try {
    assert.equal(store.shouldTrack(LARGE_MESSAGE_THRESHOLD_BYTES - 1), false);
    assert.equal(store.shouldTrack(LARGE_MESSAGE_THRESHOLD_BYTES), true);

    const prefixSha256 = await computePrefixSha256(filePath);
    const tracker = store.createTracker({
      fileId: '99887766',
      totalParts: 40,
      partBytes: 512 * 1024,
      prefixSha256,
    });

    // 15 partes com tempo < 1s ainda nao gravam em disco
    for (let i = 0; i < 15; i++) {
      await tracker.markCompleted(i);
    }
    assert.equal(await store.load('99887766'), null);

    // 16a parte dispara flush automatico
    await tracker.markCompleted(15);
    const cp16 = await store.load('99887766');
    assert.ok(cp16);
    assert.equal(cp16.completedParts.length, 16);

    // 1 parte extra apos 1000ms tambem dispara flush
    fakeNow = 2500;
    await tracker.markCompleted(16);
    const cp17 = await store.load('99887766');
    assert.equal(cp17.completedParts.length, 17);

    // Retomada com mesmo prefixSha256 pula as 17 partes
    const resumed = await store.prepareResume({
      fileId: '99887766',
      totalParts: 40,
      partBytes: 512 * 1024,
      prefixSha256,
    });
    assert.equal(resumed.size, 17);
    assert.equal(resumed.has(0), true);
    assert.equal(resumed.has(16), true);

    await tracker.finish();
    assert.equal(await store.load('99887766'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UploadPartCheckpointStore invalida e reinicia do zero quando prefixSha256 muda', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-cp-inv-'));
  const store = new UploadPartCheckpointStore(dir);

  try {
    await store.save({
      v: 1,
      fileId: 'fid-123',
      totalParts: 20,
      partBytes: 512 * 1024,
      completedParts: [0, 1, 2, 3, 4],
      prefixSha256: 'a'.repeat(64),
      updatedAt: Date.now(),
    });

    const resumed = await store.prepareResume({
      fileId: 'fid-123',
      totalParts: 20,
      partBytes: 512 * 1024,
      prefixSha256: 'b'.repeat(64),
    });

    assert.equal(resumed.size, 0, 'divergencia de prefixSha256 deve reiniciar do zero');
    assert.equal(await store.load('fid-123'), null, 'checkpoint antigo deve ser removido');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramStorage.setBotTokens normaliza tokens e _uploadParts retoma mensagem >= 10 MiB via UploadPartCheckpointStore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-part-cp-'));
  const bigFile = path.join(dir, 'large-10m.bin');
  fs.writeFileSync(bigFile, crypto.randomBytes(10 * 1024 * 1024));

  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    partCheckpointDir: dir,
    log: () => {},
  });
  storage.setBotTokens([' botA ', 'botA', 'botB', '']);
  assert.deepEqual(storage._botTokens, ['botA', 'botB']);

  const sentParts = [];
  let shouldFailOnPart = 5;
  storage._botPool = {
    laneCount: 1,
    async acquire() {
      return { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } };
    },
    async senderFor() {
      return {
        async send(req) {
          if (req.filePart === shouldFailOnPart) {
            throw Object.assign(new Error('ABORTED'), { code: 'ECONNABORTED' });
          }
          sentParts.push(req.filePart);
        },
      };
    },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };

  try {
    await assert.rejects(
      () => storage._uploadParts(bigFile, 10 * 1024 * 1024, 'large-10m.bin'),
      /ABORTED/
    );
    assert.deepEqual(sentParts, [0, 1, 2, 3, 4]);

    // Retoma sem reenviar partes 0..4
    shouldFailOnPart = -1;
    await storage._uploadParts(bigFile, 10 * 1024 * 1024, 'large-10m.bin');
    assert.equal(sentParts.length, 20);
    assert.deepEqual(sentParts.slice(5), Array.from({ length: 15 }, (_, i) => i + 5));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_uploadParts retoma do ultimo RPC confirmado com parte maior que 512 KiB para ficar abaixo de 4000 partes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-large-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, 'large-over-2gb.bin');
  fs.writeFileSync(filePath, crypto.randomBytes(1024));
  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    partCheckpointDir: path.join(dir, 'checkpoints'),
    log: () => {},
  });
  const largeSize = Math.ceil(2.1 * 1024 ** 3);
  const sentParts = [];
  const sentFileIds = [];
  let failPart = 5;
  storage._readFileSlice = async (_fh, _localPath, _begin, len) => Buffer.alloc(len);
  storage._botPool = {
    laneCount: 1,
    async acquire() {
      return { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } };
    },
    async senderFor() {
      return {
        async send(req) {
          if (req.filePart === failPart) {
            throw Object.assign(new Error('ETIMEDOUT'), { code: 'ECONNABORTED' });
          }
          sentParts.push(req.filePart);
          sentFileIds.push(req.fileId.toString());
        },
      };
    },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };

  const firstStats = {};
  await assert.rejects(
    () => storage._uploadParts(filePath, largeSize, path.basename(filePath), null, firstStats),
    /ETIMEDOUT/
  );
  assert.equal(firstStats.partSize, undefined, 'stats só são concluídos quando o upload termina');
  assert.deepEqual(sentParts, [0, 1, 2, 3, 4]);
  const checkpointFiles = fs.readdirSync(path.join(dir, 'checkpoints'));
  assert.equal(checkpointFiles.length, 1);
  const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, 'checkpoints', checkpointFiles[0]), 'utf8'));
  assert.deepEqual(checkpoint.completedParts, [0, 1, 2, 3, 4]);
  assert.equal(checkpoint.partBytes, 1024 * 1024);

  failPart = -1;
  const resumedStats = {};
  const handle = await storage._uploadParts(filePath, largeSize, path.basename(filePath), null, resumedStats);
  const expectedParts = Math.ceil(largeSize / (1024 * 1024));
  assert.equal(resumedStats.partSize, 1024 * 1024, 'a parte cresce só o necessário para caber em 4000 partes');
  assert.equal(resumedStats.partCount, expectedParts);
  assert.ok(resumedStats.partCount <= 4000);
  assert.equal(handle.parts, expectedParts);
  assert.deepEqual(sentParts.slice(0, 5), [0, 1, 2, 3, 4], 'partes confirmadas antes da falha não devem ser reenviadas');
  assert.deepEqual(sentParts.slice(5), Array.from({ length: expectedParts - 5 }, (_, i) => i + 5));
  assert.equal(new Set(sentFileIds).size, 1, 'retomada deve reutilizar o mesmo fileId MTProto');
  assert.equal(fs.readdirSync(path.join(dir, 'checkpoints')).length, 0, 'checkpoint é removido após sucesso');
});

test('deriveDeterministicFileId e UploadPartCheckpointStore isolam sessoes por ownerId e dcId', async (t) => {
  const { deriveDeterministicFileId } = require('../src/telegram/upload-helpers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prefixSha = 'a'.repeat(64);
  const fidPrimaryDc2 = deriveDeterministicFileId(prefixSha, 'video.mkv', 20 * 1024 * 1024, 512 * 1024, 'primary', 2);
  const fidBot1Dc2 = deriveDeterministicFileId(prefixSha, 'video.mkv', 20 * 1024 * 1024, 512 * 1024, 'bot-1', 2);
  const fidPrimaryDc4 = deriveDeterministicFileId(prefixSha, 'video.mkv', 20 * 1024 * 1024, 512 * 1024, 'primary', 4);

  assert.notEqual(fidPrimaryDc2.toString(), fidBot1Dc2.toString(), 'ownerId diferente deve gerar fileId distinto');
  assert.notEqual(fidPrimaryDc2.toString(), fidPrimaryDc4.toString(), 'dcId diferente deve gerar fileId distinto');

  const store = new UploadPartCheckpointStore(dir, { flushPartInterval: 1 });
  const tr = store.createTracker({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    prefixSha256: prefixSha,
    ownerId: 'primary',
    dcId: 2,
  });
  await tr.markCompleted(0);
  await tr.markCompleted(1);

  const sameScope = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    prefixSha256: prefixSha,
    ownerId: 'primary',
    dcId: 2,
  });
  assert.deepEqual([...sameScope], [0, 1]);

  const diffOwner = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    prefixSha256: prefixSha,
    ownerId: 'bot-1',
    dcId: 2,
  });
  assert.equal(diffOwner.size, 0, 'sessao de outro bot nao pode reaproveitar partes');

  const diffDc = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    prefixSha256: prefixSha,
    ownerId: 'primary',
    dcId: 4,
  });
  assert.equal(diffDc.size, 0, 'sessao de outro DC nao pode reaproveitar partes');
});
