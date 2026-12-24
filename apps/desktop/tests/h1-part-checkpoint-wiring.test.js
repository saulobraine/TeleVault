'use strict';

// H1 v2 wiring: authenticated part checkpoint enabled only after vault unlock with a
// secure safeStorage backend; locked vault keeps the feature inert (no throw).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Engine } = require('../src/engine');
const { PART_CHECKPOINT_KEY_ID } = require('../src/telegram/part-checkpoint-key');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (value) => Buffer.from(`enc:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (value) => {
      const raw = value.toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('envelope invalido');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    },
  };
}

function makeEngine(t, options = {}) {
  const dir = tempDir(t, 'tv-h1-wire-');
  const logs = [];
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: 'a'.repeat(32) },
    log: (line) => logs.push(String(line)),
    safeStorageProvider: options.safeStorageProvider,
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });
  return { engine, dir, logs };
}

function attachFakeBotPool(storage, behavior) {
  const sent = [];
  storage._botPool = {
    laneCount: 1,
    async acquire() {
      return { bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } };
    },
    async senderFor() {
      return {
        async send(req) {
          if (behavior && behavior(req, sent)) return;
          sent.push(req.filePart);
        },
      };
    },
    reportSuccess() {},
    reportFlood() {},
    release() {},
  };
  return sent;
}

test('fiacao (a) — apos unlock, partCheckpointKeyProvider e partCheckpointDir estao ambos presentes', async (t) => {
  const { engine, dir } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  assert.equal(engine.tg._partCheckpointStore, null, 'antes do unlock a feature fica inerte');

  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });

  assert.ok(engine.tg._partCheckpointKeyProvider, 'provider de chave presente apos unlock');
  assert.ok(engine.tg._partCheckpointStore, 'store de checkpoint presente apos unlock');
  assert.equal(engine.tg._partCheckpointStore.checkpointDir, path.join(dir, 'part-cp'));
  assert.equal(engine.tg._partCheckpointStore.keyProvider, engine.tg._partCheckpointKeyProvider);
});

test('fiacao (b) — antes do unlock / com cofre bloqueado nada e injetado e nada lanca', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  assert.doesNotThrow(() => engine._newClient(''));
  assert.equal(engine.tg._partCheckpointStore, null);
  assert.equal(engine.tg._partCheckpointKeyProvider, null);

  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });
  assert.ok(engine.tg._partCheckpointStore);

  await engine.vaultBloquear();
  assert.equal(engine.tg._partCheckpointStore, null, 'bloquear o cofre desliga o checkpoint');
  assert.equal(engine.tg._partCheckpointKeyProvider, null);
});

test('fiacao (c) — backend inseguro (basic_text) nao liga a feature e loga a degradacao', async (t) => {
  const { engine, logs } = makeEngine(t, {
    safeStorageProvider: () => fakeSafeStorage({ backend: 'basic_text' }),
  });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });

  assert.equal(engine.tg._partCheckpointStore, null, 'basic_text nao pode habilitar checkpoint');
  assert.equal(engine.tg._partCheckpointKeyProvider, null);
  assert.ok(logs.some((line) => /checkpoint/i.test(line) && /basic_text|insegur|desligad/i.test(line)), 'degradacao logada');
});

test('fiacao (c2) — safeStorage indisponivel nao liga a feature e loga', async (t) => {
  const { engine, logs } = makeEngine(t, {
    safeStorageProvider: () => fakeSafeStorage({ available: false }),
  });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });

  assert.equal(engine.tg._partCheckpointStore, null);
  assert.equal(engine.tg._partCheckpointKeyProvider, null);
  assert.ok(logs.some((line) => /checkpoint/i.test(line)));
});

test('fiacao (d) — upload >= 10 MiB usa o checkpoint autenticado ponta a ponta e retoma', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });

  const filePath = path.join(engine.dataDir, 'large-10m.bin');
  const content = crypto.randomBytes(10 * 1024 * 1024);
  fs.writeFileSync(filePath, content);

  let failPart = 5;
  const sentFirst = attachFakeBotPool(engine.tg, (req) => {
    if (req.filePart === failPart) {
      failPart = -1;
      throw Object.assign(new Error('ABORTED'), { code: 'ECONNABORTED' });
    }
    return false;
  });

  await assert.rejects(() => engine.tg._uploadParts(filePath, content.length, 'large-10m.bin'), /ABORTED/);
  assert.deepEqual(sentFirst, [0, 1, 2, 3, 4]);

  const checkpointDir = path.join(engine.dataDir, 'part-cp');
  const files = fs.readdirSync(checkpointDir).filter((name) => name.endsWith('.part-cp.json'));
  assert.equal(files.length, 1, 'checkpoint autenticado gravado em disco');
  const record = JSON.parse(fs.readFileSync(path.join(checkpointDir, files[0]), 'utf8'));
  assert.equal(record.kid, PART_CHECKPOINT_KEY_ID);
  assert.ok(record.mac, 'registro carrega MAC');
  assert.ok(fs.existsSync(path.join(engine.dataDir, 'checkpoint-key.json')), 'envelope selado criado');

  const sentResume = attachFakeBotPool(engine.tg);
  await engine.tg._uploadParts(filePath, content.length, 'large-10m.bin');
  assert.deepEqual(sentResume, Array.from({ length: 15 }, (_, i) => i + 5), 'retoma sem reenviar 0..4');
});

test('fiacao (e) — unmountDrive desliga a fiacao e um upload >= 10 MiB nao lanca CheckpointKeyUnavailableError', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });
  assert.ok(engine.tg._partCheckpointStore, 'fiacao ativa apos unlock');

  await engine.unmount();
  assert.equal(engine.tg._partCheckpointKeyProvider, null, 'unmount desliga o provider');
  assert.equal(engine.tg._partCheckpointStore, null, 'unmount desliga o store');

  const filePath = path.join(engine.dataDir, 'after-unmount-10m.bin');
  const content = crypto.randomBytes(10 * 1024 * 1024);
  fs.writeFileSync(filePath, content);
  const sent = attachFakeBotPool(engine.tg);
  await engine.tg._uploadParts(filePath, content.length, 'after-unmount-10m.bin');
  assert.equal(sent.length, 20, 'upload segue sem checkpoint e sem CheckpointKeyUnavailableError');
});

test('fiacao (e2) — shutdown (clearKeys) desliga a fiacao e um upload >= 10 MiB nao lanca CheckpointKeyUnavailableError', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });
  assert.ok(engine.tg._partCheckpointStore, 'fiacao ativa apos unlock');

  await engine.shutdown();
  assert.equal(engine.tg._partCheckpointKeyProvider, null, 'shutdown desliga o provider');
  assert.equal(engine.tg._partCheckpointStore, null, 'shutdown desliga o store');

  const filePath = path.join(engine.dataDir, 'after-shutdown-10m.bin');
  const content = crypto.randomBytes(10 * 1024 * 1024);
  fs.writeFileSync(filePath, content);
  const sent = attachFakeBotPool(engine.tg);
  await engine.tg._uploadParts(filePath, content.length, 'after-shutdown-10m.bin');
  assert.equal(sent.length, 20, 'upload segue sem checkpoint e sem CheckpointKeyUnavailableError');
});

test('fiacao (f) — whitelist de backend: somente dpapi/keychain/gnome_libsecret/kwallet* habilitam', () => {
  const { isSecureStorageBackend, resolveStorageBackend } = require('../src/engine/part-checkpoint-wiring');
  const withBackend = (backend) => ({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: (v) => Buffer.from(v),
    decryptString: (b) => b.toString(),
  });

  for (const backend of ['dpapi', 'keychain', 'gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
    assert.equal(isSecureStorageBackend(withBackend(backend)), true, `${backend} deve ser aceito`);
  }
  for (const backend of ['unknown', 'basic_text', 'outro-backend', '']) {
    assert.equal(isSecureStorageBackend(withBackend(backend)), false, `${backend} deve ser recusado`);
  }
  const noFunction = {
    isEncryptionAvailable: () => true,
    encryptString: (v) => Buffer.from(v),
    decryptString: (b) => b.toString(),
  };
  assert.equal(isSecureStorageBackend(noFunction, 'linux'), false, 'funcao ausente no linux e insegura');
  assert.equal(resolveStorageBackend(noFunction, 'win32'), 'dpapi', 'Windows sem funcao equivale a DPAPI');
  assert.equal(resolveStorageBackend(noFunction, 'darwin'), 'keychain', 'macOS sem funcao equivale a Keychain');
});

test('fiacao (g) — backend unknown nao liga a feature e loga o motivo', async (t) => {
  const { engine, logs } = makeEngine(t, {
    safeStorageProvider: () => fakeSafeStorage({ backend: 'unknown' }),
  });
  engine._newClient('');
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });

  assert.equal(engine.tg._partCheckpointStore, null, 'backend unknown nao pode habilitar checkpoint');
  assert.equal(engine.tg._partCheckpointKeyProvider, null);
  assert.ok(logs.some((line) => /checkpoint/i.test(line) && /unknown|insegur/i.test(line)), 'motivo logado');
});

function fakeNativeMount() {
  const controller = {
    running: false,
    starting: false,
    syncRootPath: 'C:\Users\admin\TeleVault',
    async start() {
      controller.starting = true;
      controller.running = true;
      controller.starting = false;
      return true;
    },
    async stop() {
      controller.starting = false;
      controller.running = false;
    },
    setSyncRootPath(nextPath) {
      controller.syncRootPath = nextPath;
    },
  };
  return controller;
}

test('fiacao (h) — unmount + re-mount sem novo unlock religa o checkpoint enquanto a chave segue destravada', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  engine.setNativeMount(fakeNativeMount());
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });
  await engine._startServer();
  engine.user = { id: '1', name: 'Teste', username: 'teste', phone: '' };
  engine.status = 'conectado';
  assert.ok(engine.tg._partCheckpointStore, 'fiacao ativa apos unlock');

  await engine.mount();
  await engine.unmount();
  assert.equal(engine.tg._partCheckpointStore, null, 'unmount desliga');

  await engine.mount();
  assert.ok(engine.tg._partCheckpointKeyProvider, 're-mount sem novo unlock religa o provider');
  assert.ok(engine.tg._partCheckpointStore, 're-mount sem novo unlock religa o store');
  assert.equal(engine.tg._partCheckpointStore.checkpointDir, path.join(engine.dataDir, 'part-cp'));
});

test('fiacao (h2) — re-mount com chave nula mantem checkpoint nulo e nao lanca CheckpointKeyUnavailableError', async (t) => {
  const { engine } = makeEngine(t, { safeStorageProvider: () => fakeSafeStorage() });
  engine._newClient('');
  engine.setNativeMount(fakeNativeMount());
  await engine.vaultConfigurar({ password: 'senha-de-teste-forte' });
  await engine._startServer();
  engine.user = { id: '1', name: 'Teste', username: 'teste', phone: '' };
  engine.status = 'conectado';

  await engine.mount();
  await engine.unmount();
  engine.vaultManager.clearKeys();

  await assert.rejects(
    () => engine.mount(),
    (error) => !/CheckpointKeyUnavailable|CHECKPOINT_KEY_UNAVAILABLE/.test(String(error && error.code) + ' ' + String(error && error.message)),
  );
  assert.equal(engine.tg._partCheckpointKeyProvider, null, 'chave nula mantem provider nulo');
  assert.equal(engine.tg._partCheckpointStore, null, 'chave nula mantem store nulo');
});
