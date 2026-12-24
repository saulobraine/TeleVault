'use strict';

// H1 v2 — authenticated intra-message part checkpoints (T1..T7).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  UploadPartCheckpointStore,
  canonicalCheckpointPayload,
  computeCheckpointMac,
} = require('../src/telegram/upload-part-checkpoint');
const {
  PART_CHECKPOINT_KEY_ID,
  PART_CHECKPOINT_HKDF_INFO,
  CheckpointKeyUnavailableError,
  PartCheckpointKeyVault,
  derivePartCheckpointKey,
} = require('../src/telegram/part-checkpoint-key');

const CONTENT_SHA = 'a'.repeat(64);

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function staticKeyProvider(key, kid = PART_CHECKPOINT_KEY_ID) {
  // The store zeroes the resolved key buffer after use, so each call returns a fresh copy.
  return { resolveKey: async () => ({ kid, key: Buffer.from(key) }) };
}

function baseTarget(overrides = {}) {
  return {
    fileId: 'fid-1',
    totalParts: 8,
    partBytes: 512 * 1024,
    contentSha256: CONTENT_SHA,
    ...overrides,
  };
}

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`fake-sealed:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (value) => {
      const raw = value.toString('utf8');
      if (!raw.startsWith('fake-sealed:')) throw new Error('envelope invalido');
      return Buffer.from(raw.slice('fake-sealed:'.length), 'base64').toString('utf8');
    },
  };
}

async function seedValidCheckpoint(store, overrides = {}) {
  const tracker = store.createTracker({
    ...baseTarget(),
    completedParts: [],
    ...overrides,
  });
  await tracker.markCompleted(0);
  await tracker.markCompleted(1);
  await tracker.flush();
  return store.filePathFor(overrides.fileId ?? 'fid-1', overrides.ownerId, overrides.dcId);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

test('T1 — tag adulterado: completedParts forjado invalida o MAC e o checkpoint e descartado', async (t) => {
  const dir = tempDir(t, 'tv-h1-t1-');
  const key = Buffer.alloc(32, 0x11);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = await seedValidCheckpoint(store);

  const record = readJson(filePath);
  record.completedParts = [...record.completedParts, 7];
  delete record.mac;
  fs.writeFileSync(filePath, JSON.stringify(record));

  const result = await store.prepareResume(baseTarget());
  assert.equal(result.rejected, true, 'MAC ausente deve rejeitar o registro');
  assert.equal(result.completedParts.size, 0, 'nenhuma parte forjada pode ser pulada');
  assert.equal(fs.existsSync(filePath), false, 'checkpoint invalido e removido');
});

test('T1b — tag adulterado: MAC com tag alterado e rejeitado e removido', async (t) => {
  const dir = tempDir(t, 'tv-h1-t1b-');
  const key = Buffer.alloc(32, 0x22);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = await seedValidCheckpoint(store);

  const record = readJson(filePath);
  const macBytes = Buffer.from(record.mac, 'base64');
  macBytes[0] ^= 0xff;
  record.mac = macBytes.toString('base64');
  fs.writeFileSync(filePath, JSON.stringify(record));

  const result = await store.prepareResume(baseTarget());
  assert.equal(result.rejected, true);
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T2 — kid desconhecido e rejeitado mesmo com MAC valido para a chave corrente', async (t) => {
  const dir = tempDir(t, 'tv-h1-t2-');
  const key = Buffer.alloc(32, 0x33);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = await seedValidCheckpoint(store);

  const record = readJson(filePath);
  record.kid = 'cp-hmac-v99';
  record.mac = computeCheckpointMac(key, canonicalCheckpointPayload(record)).toString('base64');
  fs.writeFileSync(filePath, JSON.stringify(record));

  const result = await store.prepareResume(baseTarget());
  assert.equal(result.rejected, true, 'kid desconhecido nao pode ser aceito');
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T3 — registro v1 legado e descartado sem erro e sem reutilizar partes', async (t) => {
  const dir = tempDir(t, 'tv-h1-t3-');
  const key = Buffer.alloc(32, 0x44);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = store.filePathFor('fid-legacy');
  fs.writeFileSync(filePath, JSON.stringify({
    v: 1,
    fileId: 'fid-legacy',
    totalParts: 8,
    partBytes: 512 * 1024,
    completedParts: [0, 1, 2],
    prefixSha256: CONTENT_SHA,
    updatedAt: Date.now(),
  }));

  const result = await store.prepareResume(baseTarget({ fileId: 'fid-legacy' }));
  assert.equal(result.rejected, true, 'v1 legado deve ser descartado');
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T3b — JSON corrompido/truncado e descartado sem throw nao tratado', async (t) => {
  const dir = tempDir(t, 'tv-h1-t3b-');
  const key = Buffer.alloc(32, 0x45);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = store.filePathFor('fid-corrupt');
  fs.writeFileSync(filePath, '{"v":2,"kid":"cp-hmac-v2","fileId":"fid-corrupt","total');

  const result = await store.prepareResume(baseTarget({ fileId: 'fid-corrupt' }));
  assert.equal(result.rejected, true);
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T4 — fileSha256 divergente descarta o checkpoint do arquivo anterior', async (t) => {
  const dir = tempDir(t, 'tv-h1-t4-');
  const key = Buffer.alloc(32, 0x55);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = await seedValidCheckpoint(store);

  const result = await store.prepareResume(baseTarget({ contentSha256: 'b'.repeat(64) }));
  assert.equal(result.rejected, true, 'conteudo diferente nao pode retomar');
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T5 — sem safeStorage o cofre falha fechado com erro nomeado', async (t) => {
  const dir = tempDir(t, 'tv-h1-t5-');
  const masterKey = Buffer.alloc(32, 0x66);
  const vault = new PartCheckpointKeyVault({
    envelopePath: path.join(dir, 'checkpoint-key.json'),
    masterKeyProvider: () => masterKey,
    safeStorageProvider: () => null,
  });

  await assert.rejects(
    () => vault.resolveKey(),
    (error) => error instanceof CheckpointKeyUnavailableError && error.code === 'CHECKPOINT_KEY_UNAVAILABLE',
  );
});

test('T5b — safeStorage indisponivel aborta o save do checkpoint (fail-closed alto)', async (t) => {
  const dir = tempDir(t, 'tv-h1-t5b-');
  const masterKey = Buffer.alloc(32, 0x67);
  const vault = new PartCheckpointKeyVault({
    envelopePath: path.join(dir, 'checkpoint-key.json'),
    masterKeyProvider: () => masterKey,
    safeStorageProvider: () => fakeSafeStorage(false),
  });
  const store = new UploadPartCheckpointStore(dir, { keyProvider: vault });

  await assert.rejects(
    () => store.save({
      v: 2,
      fileId: 'fid-fail',
      totalParts: 8,
      partBytes: 512 * 1024,
      completedParts: [0],
      contentSha256: CONTENT_SHA,
      updatedAt: Date.now(),
    }),
    (error) => error.code === 'CHECKPOINT_KEY_UNAVAILABLE',
  );
});

test('T6 — checkpoint valido e aceito e retoma as partes concluidas', async (t) => {
  const dir = tempDir(t, 'tv-h1-t6-');
  const key = Buffer.alloc(32, 0x77);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  await seedValidCheckpoint(store);

  const loaded = await store.load('fid-1');
  assert.ok(loaded, 'checkpoint valido deve carregar');
  assert.equal(loaded.kid, PART_CHECKPOINT_KEY_ID);

  const result = await store.prepareResume(baseTarget());
  assert.equal(result.rejected, false);
  assert.deepEqual([...result.completedParts].sort((a, b) => a - b), [0, 1]);
});

test('T7 — a chave nunca e gravada em claro nos arquivos do checkpoint', async (t) => {
  const dir = tempDir(t, 'tv-h1-t7-');
  const masterKey = Buffer.alloc(32, 0x88);
  const vault = new PartCheckpointKeyVault({
    envelopePath: path.join(dir, 'checkpoint-key.json'),
    masterKeyProvider: () => masterKey,
    safeStorageProvider: () => fakeSafeStorage(true),
  });
  const derived = derivePartCheckpointKey(masterKey, crypto.createHash('sha256').update('salt-probe').digest());
  assert.equal(derived.length, 32);
  assert.equal(PART_CHECKPOINT_HKDF_INFO, 'televault:partcp:v2');

  const store = new UploadPartCheckpointStore(dir, { keyProvider: vault });
  await seedValidCheckpoint(store);
  const resolved = await vault.resolveKey();
  const forbidden = [
    resolved.key.toString('hex'),
    resolved.key.toString('base64'),
    masterKey.toString('hex'),
    masterKey.toString('base64'),
  ];

  const files = fs.readdirSync(dir);
  assert.ok(files.length >= 2, 'envelope e checkpoint devem existir');
  for (const name of files) {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const needle of forbidden) {
      assert.equal(raw.includes(needle), false, `segredo vazou no arquivo ${name}`);
    }
  }
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, 'checkpoint-key.json'), 'utf8'));
  assert.equal(envelope.kid, PART_CHECKPOINT_KEY_ID);
  assert.ok(envelope.sealedB64, 'envelope deve conter o material selado');
});

test('T8 — campo extra desconhecido no registro e rejeitado e descartado', async (t) => {
  const dir = tempDir(t, 'tv-h1-t8-');
  const key = Buffer.alloc(32, 0x12);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const filePath = await seedValidCheckpoint(store);

  const record = readJson(filePath);
  record.partsOcultas = [4, 5];
  record.mac = computeCheckpointMac(key, canonicalCheckpointPayload(record)).toString('base64');
  fs.writeFileSync(filePath, JSON.stringify(record));

  const result = await store.prepareResume(baseTarget());
  assert.equal(result.rejected, true, 'campo desconhecido nao pode ser aceito mesmo com MAC valido');
  assert.equal(result.completedParts.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('T9 — adulterar ownerId ou dcId invalida o MAC', async (t) => {
  const dir = tempDir(t, 'tv-h1-t9-');
  const key = Buffer.alloc(32, 0x23);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  const target = baseTarget({ ownerId: 'primary', dcId: 2 });
  const tracker = store.createTracker({ ...target, completedParts: [] });
  await tracker.markCompleted(0);
  await tracker.flush();
  const filePath = store.filePathFor(target.fileId, target.ownerId, target.dcId);

  const tamperedOwner = readJson(filePath);
  tamperedOwner.ownerId = 'bot-9';
  fs.writeFileSync(filePath, JSON.stringify(tamperedOwner));
  assert.equal(await store.load(target.fileId, target.ownerId, target.dcId), null, 'ownerId adulterado invalida o MAC');

  const tamperedDc = readJson(filePath);
  tamperedDc.ownerId = target.ownerId;
  tamperedDc.dcId = 4;
  fs.writeFileSync(filePath, JSON.stringify(tamperedDc));
  assert.equal(await store.load(target.fileId, target.ownerId, target.dcId), null, 'dcId adulterado invalida o MAC');

  const result = await store.prepareResume(target);
  assert.equal(result.rejected, true);
  assert.equal(result.completedParts.size, 0);
});

test('T11 — keyProvider ausente falha fechado com CheckpointKeyUnavailableError', async (t) => {
  const dir = tempDir(t, 'tv-h1-t11-');
  const store = new UploadPartCheckpointStore(dir);

  await assert.rejects(
    () => store.prepareResume(baseTarget()),
    (error) => error instanceof CheckpointKeyUnavailableError && error.code === 'CHECKPOINT_KEY_UNAVAILABLE',
  );
  await assert.rejects(
    () => store.save({
      v: 2,
      fileId: 'fid-x',
      totalParts: 4,
      partBytes: 512 * 1024,
      completedParts: [0],
      contentSha256: CONTENT_SHA,
      updatedAt: Date.now(),
    }),
    (error) => error.code === 'CHECKPOINT_KEY_UNAVAILABLE',
  );
});

test('T10 — checkpoint rejeitado: upload escolhe fileId aleatorio novo, nunca o deterministico', async (t) => {
  const dir = tempDir(t, 'tv-h1-t10-');
  const filePath = path.join(dir, 'large-10m.bin');
  const content = crypto.randomBytes(10 * 1024 * 1024);
  fs.writeFileSync(filePath, content);
  const { TelegramStorage } = require('../src/telegram');
  const { deriveDeterministicFileId } = require('../src/telegram/upload-helpers');
  const contentSha256 = await require('../src/telegram/upload-part-checkpoint').computeFileSha256(filePath);
  const partBytes = 512 * 1024;
  const deterministic = deriveDeterministicFileId(contentSha256, 'large-10m.bin', content.length, partBytes, 'primary', 0).toString();

  const key = Buffer.alloc(32, 0x34);
  const store = new UploadPartCheckpointStore(dir, { keyProvider: staticKeyProvider(key) });
  await store.save({
    v: 2,
    fileId: deterministic,
    totalParts: 20,
    partBytes,
    completedParts: [0, 1],
    contentSha256,
    ownerId: 'primary',
    dcId: 0,
    updatedAt: Date.now(),
  });
  const recordPath = store.filePathFor(deterministic, 'primary', 0);
  const record = readJson(recordPath);
  record.completedParts = [0, 1, 2, 3, 4, 5, 6, 7];
  delete record.mac;
  fs.writeFileSync(recordPath, JSON.stringify(record));

  const storage = new TelegramStorage({
    apiId: 12345,
    apiHash: 'hash',
    partCheckpointDir: dir,
    partCheckpointKeyProvider: staticKeyProvider(key),
    log: () => {},
  });
  const fileIds = [];
  const sentParts = [];
  storage._botPool = {
    laneCount: 1,
    async acquire() { return { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }; },
    async senderFor() {
      return {
        async send(req) {
          fileIds.push(String(req.fileId));
          sentParts.push(req.filePart);
        },
      };
    },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };

  await storage._uploadParts(filePath, content.length, 'large-10m.bin');
  assert.equal(new Set(fileIds).size, 1, 'todos os envios usam um unico fileId');
  assert.notEqual(fileIds[0], deterministic, 'fileId deterministico rejeitado nao pode ser reutilizado');
  assert.deepEqual(sentParts.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i), 'checkpoint rejeitado nao pula partes');
});

test('T12 — rotacao por troca de master key invalida checkpoints e e logada', async (t) => {
  const dir = tempDir(t, 'tv-h1-t12-');
  const envelopePath = path.join(dir, 'checkpoint-key.json');
  const storage = fakeSafeStorage(true);
  const keyA = Buffer.alloc(32, 0x91);
  const keyB = Buffer.alloc(32, 0x92);

  const vaultA = new PartCheckpointKeyVault({
    envelopePath,
    masterKeyProvider: () => keyA,
    safeStorageProvider: () => storage,
  });
  const resolvedA = await vaultA.resolveKey();
  const storeA = new UploadPartCheckpointStore(dir, { keyProvider: vaultA });
  await seedValidCheckpoint(storeA);

  const logs = [];
  const vaultB = new PartCheckpointKeyVault({
    envelopePath,
    masterKeyProvider: () => keyB,
    safeStorageProvider: () => storage,
    log: (line) => logs.push(line),
  });
  const resolvedB = await vaultB.resolveKey();
  assert.equal(resolvedB.key.equals(resolvedA.key), false, 'troca de master key deve derivar chave nova');
  assert.equal(logs.length, 1, 'rotacao deve ser logada');
  assert.match(logs[0], /rotacionada/);

  const storeB = new UploadPartCheckpointStore(dir, { keyProvider: vaultB });
  const result = await storeB.prepareResume(baseTarget());
  assert.equal(result.rejected, true, 'checkpoint da chave antiga nao verifica sob a nova');
  assert.equal(result.completedParts.size, 0);
});

test('T13 — kid divergente ou envelope ilegivel rotaciona a chave com log e regrava o envelope', async (t) => {
  const dir = tempDir(t, 'tv-h1-t13-');
  const envelopePath = path.join(dir, 'checkpoint-key.json');
  const storage = fakeSafeStorage(true);
  const masterKey = Buffer.alloc(32, 0xaa);
  const logs = [];
  const vault = new PartCheckpointKeyVault({
    envelopePath,
    masterKeyProvider: () => masterKey,
    safeStorageProvider: () => storage,
    log: (line) => logs.push(line),
  });
  const first = await vault.resolveKey();
  const original = readJson(envelopePath);

  fs.writeFileSync(envelopePath, JSON.stringify({ ...original, kid: 'cp-hmac-v0' }));
  const afterKid = await vault.resolveKey();
  assert.equal(afterKid.key.equals(first.key), false, 'kid divergente rotaciona a chave');
  assert.equal(readJson(envelopePath).kid, PART_CHECKPOINT_KEY_ID, 'envelope regravado com kid corrente');
  assert.ok(logs.some((line) => /kid-divergente/.test(line)), 'motivo da rotacao logado');

  const beforeBroken = readJson(envelopePath);
  fs.writeFileSync(envelopePath, JSON.stringify({ ...beforeBroken, sealedB64: Buffer.from('lixo').toString('base64') }));
  const afterBroken = await vault.resolveKey();
  assert.equal(afterBroken.key.equals(afterKid.key), false, 'envelope ilegivel rotaciona a chave');
  assert.ok(logs.some((line) => /envelope-invalido/.test(line)), 'motivo da rotacao logado');
});
