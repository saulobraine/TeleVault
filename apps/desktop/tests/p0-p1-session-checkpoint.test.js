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
  computeFileSha256,
  computeFileHandleSha256,
  LARGE_MESSAGE_THRESHOLD_BYTES,
} = require('../src/telegram/upload-part-checkpoint');

const TEST_CHECKPOINT_KEY = { resolveKey: async () => ({ kid: 'cp-hmac-v2', key: Buffer.alloc(32, 0x5a) }) };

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

test('UploadPartCheckpointStore persiste em lotes de 16 partes ou 1s, retoma e remove ao concluir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-cp-'));
  const filePath = path.join(dir, 'big.bin');
  fs.writeFileSync(filePath, crypto.randomBytes(256 * 1024));

  let fakeNow = 1000;
  const store = new UploadPartCheckpointStore(dir, {
    flushPartInterval: 16,
    flushTimeMs: 1000,
    now: () => fakeNow,
    keyProvider: TEST_CHECKPOINT_KEY,
  });

  try {
    assert.equal(store.shouldTrack(LARGE_MESSAGE_THRESHOLD_BYTES - 1), false);
    assert.equal(store.shouldTrack(LARGE_MESSAGE_THRESHOLD_BYTES), true);

    const contentSha256 = await computeFileSha256(filePath);
    const tracker = store.createTracker({
      fileId: '99887766',
      totalParts: 40,
      partBytes: 512 * 1024,
      contentSha256,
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

    // Retomada com mesmo contentSha256 pula as 17 partes
    const resumed = await store.prepareResume({
      fileId: '99887766',
      totalParts: 40,
      partBytes: 512 * 1024,
      contentSha256,
    });
    assert.equal(resumed.completedParts.size, 17);
    assert.equal(resumed.completedParts.has(0), true);
    assert.equal(resumed.completedParts.has(16), true);

    await tracker.finish();
    assert.equal(await store.load('99887766'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFileSha256 detecta alteracoes fora do primeiro MiB', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-full-file-hash-'));
  const filePath = path.join(dir, 'same-prefix.bin');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stablePrefix = Buffer.alloc(1024 * 1024, 0x5a);
  fs.writeFileSync(filePath, Buffer.concat([stablePrefix, Buffer.from('conteudo A')]));
  const firstHash = await computeFileSha256(filePath);
  fs.writeFileSync(filePath, Buffer.concat([stablePrefix, Buffer.from('conteudo B')]));
  const secondHash = await computeFileSha256(filePath);

  assert.notEqual(firstHash, secondHash, 'mudanca apos o primeiro MiB deve invalidar a identidade do upload');
});

test('computeFileHandleSha256 calcula hash pelo descritor aberto', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fd-hash-'));
  const filePath = path.join(dir, 'content.bin');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const content = crypto.randomBytes(2 * 1024 * 1024 + 17);
  fs.writeFileSync(filePath, content);
  const file = await fs.promises.open(filePath, 'r');
  try {
    assert.equal(await computeFileHandleSha256(file, content.length), crypto.createHash('sha256').update(content).digest('hex'));
  } finally {
    await file.close();
  }
});

test('_uploadParts invalida checkpoint quando o arquivo muda durante o envio', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-mutated-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpointDir = path.join(dir, 'checkpoints');
  const filePath = path.join(dir, 'large.bin');
  const original = crypto.randomBytes(10 * 1024 * 1024);
  fs.writeFileSync(filePath, original);
  const originalStat = await fs.promises.stat(filePath);
  const storage = new TelegramStorage({ apiId: 12345, apiHash: 'hash', partCheckpointDir: checkpointDir, partCheckpointKeyProvider: TEST_CHECKPOINT_KEY, log: () => {} });
  let changed = false;
  storage._botPool = {
    laneCount: 1,
    async acquire() { return { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }; },
    async senderFor() {
      return {
        async send(req) {
          if (!changed && req.filePart === 0) {
            changed = true;
            const fd = await fs.promises.open(filePath, 'r+');
            try { await fd.write(Buffer.from([original[0] ^ 0xff]), 0, 1, 0); } finally { await fd.close(); }
            await fs.promises.utimes(filePath, originalStat.atime, originalStat.mtime);
          }
        },
      };
    },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };

  await assert.rejects(
    () => storage._uploadParts(filePath, original.length, 'large.bin'),
    /alterado durante o upload/,
  );
  assert.equal(changed, true);
  assert.deepEqual(await fs.promises.readdir(checkpointDir), [], 'checkpoint de conteúdo mutável não pode ser retomado');
});

test('UploadPartCheckpointStore invalida e reinicia do zero quando contentSha256 muda', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-part-cp-inv-'));
  const store = new UploadPartCheckpointStore(dir, { keyProvider: TEST_CHECKPOINT_KEY });

  try {
    await store.save({
      v: 2,
      fileId: 'fid-123',
      totalParts: 20,
      partBytes: 512 * 1024,
      completedParts: [0, 1, 2, 3, 4],
      contentSha256: 'a'.repeat(64),
      updatedAt: Date.now(),
    });

    const resumed = await store.prepareResume({
      fileId: 'fid-123',
      totalParts: 20,
      partBytes: 512 * 1024,
      contentSha256: 'b'.repeat(64),
    });

    assert.equal(resumed.completedParts.size, 0, 'divergencia de contentSha256 deve reiniciar do zero');
    assert.equal(resumed.rejected, true);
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
    partCheckpointKeyProvider: TEST_CHECKPOINT_KEY,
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

test('_uploadParts rejeita tamanho divergente entre argumento e descritor antes de enviar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-size-drift-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'small.bin');
  fs.writeFileSync(filePath, Buffer.alloc(1024, 7));
  const storage = new TelegramStorage({ apiId: 12345, apiHash: 'hash', log: () => {} });
  storage._botPool = { laneCount: 1 };
  await assert.rejects(() => storage._uploadParts(filePath, 512, 'small.bin'), /tamanho esperado=512, atual=1024/);
});

test('_uploadParts rejeita mensagem acima de 4000 subpartes sem exceder 512 KiB', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-large-reject-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, 'large-over-2gb.bin');
  fs.writeFileSync(filePath, crypto.randomBytes(1024));
  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    partCheckpointDir: path.join(dir, 'checkpoints'),
    partCheckpointKeyProvider: TEST_CHECKPOINT_KEY,
    log: () => {},
  });
  const largeSize = Math.ceil(2.1 * 1024 ** 3);
  storage._readFileSlice = async () => { throw new Error('não deve ler antes da validação do limite'); };
  storage._botPool = {
    laneCount: 1,
    async acquire() { throw new Error('não deve adquirir lane para arquivo inválido'); },
    async senderFor() { throw new Error('não deve criar sender para arquivo inválido'); },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };

  const stats = {};
  await assert.rejects(
    () => storage._uploadParts(filePath, largeSize, path.basename(filePath), null, stats),
    /4000 partes/,
  );
  assert.equal(stats.partSize, undefined, 'stats só são preenchidos após upload concluído');
  assert.equal(fs.existsSync(path.join(dir, 'checkpoints')), false, 'não cria checkpoint para plano inválido');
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

  const store = new UploadPartCheckpointStore(dir, { flushPartInterval: 1, keyProvider: TEST_CHECKPOINT_KEY });
  const tr = store.createTracker({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    contentSha256: prefixSha,
    ownerId: 'primary',
    dcId: 2,
  });
  await tr.markCompleted(0);
  await tr.markCompleted(1);

  const sameScope = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    contentSha256: prefixSha,
    ownerId: 'primary',
    dcId: 2,
  });
  assert.deepEqual([...sameScope.completedParts], [0, 1]);

  const diffOwner = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    contentSha256: prefixSha,
    ownerId: 'bot-1',
    dcId: 2,
  });
  assert.equal(diffOwner.completedParts.size, 0, 'sessao de outro bot nao pode reaproveitar partes');

  const diffDc = await store.prepareResume({
    fileId: fidPrimaryDc2.toString(),
    totalParts: 40,
    partBytes: 512 * 1024,
    contentSha256: prefixSha,
    ownerId: 'primary',
    dcId: 4,
  });
  assert.equal(diffDc.completedParts.size, 0, 'sessao de outro DC nao pode reaproveitar partes');
});
