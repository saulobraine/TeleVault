'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { mkdtemp, rm } = require('node:fs/promises');

const { DEFAULT_TUNING, resolveTuning } = require('../src/tuning');
const { Engine } = require('../src/engine');
const { createOptionsManager } = require('../src/engine/engine-wiring');
const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { ByteTokenBucket } = require('../src/byte-token-bucket');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { setupIpcHandlers } = require('../src/main/ipc/ipc-handlers');

const CONFIG_STORE_PATH = path.resolve(__dirname, '..', 'src', 'main', 'config-store.js');

async function withMockedElectron(fn) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-rl-userdata-'));
  const mockElectron = {
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (v) => Buffer.from(v, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
  };
  const origLoad = Module._load;
  Module._load = function patched(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  delete require.cache[CONFIG_STORE_PATH];
  try {
    return await fn({ userData, store: require(CONFIG_STORE_PATH) });
  } finally {
    Module._load = origLoad;
    delete require.cache[CONFIG_STORE_PATH];
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

test('DEFAULT_TUNING e resolveTuning suportam uploadLimitKibPerSec e downloadLimitKibPerSec >= 0 (default 0)', () => {
  assert.equal(DEFAULT_TUNING.uploadLimitKibPerSec, 0);
  assert.equal(DEFAULT_TUNING.downloadLimitKibPerSec, 0);

  const def = resolveTuning({});
  assert.equal(def.uploadLimitKibPerSec, 0);
  assert.equal(def.downloadLimitKibPerSec, 0);

  const clampedNeg = resolveTuning({ uploadLimitKibPerSec: -100, downloadLimitKibPerSec: -0.5 });
  assert.equal(clampedNeg.uploadLimitKibPerSec, 0);
  assert.equal(clampedNeg.downloadLimitKibPerSec, 0);

  const invalid = resolveTuning({ uploadLimitKibPerSec: 'abc', downloadLimitKibPerSec: Infinity });
  assert.equal(invalid.uploadLimitKibPerSec, 0);
  assert.equal(invalid.downloadLimitKibPerSec, 0);

  const valid = resolveTuning({ uploadLimitKibPerSec: 1024, downloadLimitKibPerSec: 2048.5 });
  assert.equal(valid.uploadLimitKibPerSec, 1024);
  assert.equal(valid.downloadLimitKibPerSec, 2048.5);
});

test('config-store persiste e valida >= 0 para uploadLimitKibPerSec e downloadLimitKibPerSec', async () => {
  await withMockedElectron(async ({ userData, store }) => {
    const file = path.join(userData, 'config.json');
    store.saveConfig({
      file,
      data: {
        uploadLimitKibPerSec: -50,
        downloadLimitKibPerSec: 768,
        tuning: {
          uploadLimitKibPerSec: -10,
          downloadLimitKibPerSec: 512,
        },
      },
    });
    await store.flushConfigSaves();

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.uploadLimitKibPerSec, 0);
    assert.equal(raw.downloadLimitKibPerSec, 768);
    assert.equal(raw.tuning.uploadLimitKibPerSec, 0);
    assert.equal(raw.tuning.downloadLimitKibPerSec, 512);

    // Simula arquivo editado manualmente com valores negativos.
    fs.writeFileSync(file, JSON.stringify({
      uploadLimitKibPerSec: -99,
      downloadLimitKibPerSec: 'invalido',
      tuning: { uploadLimitKibPerSec: -1, downloadLimitKibPerSec: 256 },
    }));
    const loaded = store.loadConfig(file);
    assert.equal(loaded.data.uploadLimitKibPerSec, 0);
    assert.equal(loaded.data.downloadLimitKibPerSec, 0);
    assert.equal(loaded.data.tuning.uploadLimitKibPerSec, 0);
    assert.equal(loaded.data.tuning.downloadLimitKibPerSec, 256);
  });
});

test('Engine.saveOptions e engine-wiring aplicam limites a quente no tg, _mediaPool e _downloadLimiter', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tv-rate-limit-hot-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const savedConfigs = [];
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: (cfg) => savedConfigs.push(JSON.parse(JSON.stringify(cfg))),
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine._startServer();
  engine._newClient('');

  const pool = new MediaDcConnectionPool({
    client: engine.tg.client,
    dcId: 2,
    mainDcId: 2,
    lanes: 2,
    uploadLimitKibPerSec: 0,
  });
  const downloadBucket = new ByteTokenBucket({ limitKibPerSec: 0 });
  const downloadLimiter = new ChunkRateLimiter({
    maxConcurrency: 4,
    byteBucket: downloadBucket,
  });

  engine.tg._mediaPool = pool;
  engine.tg._downloadLimiter = downloadLimiter;

  const optsManager = createOptionsManager(engine);
  const applied = await optsManager.apply({
    uploadLimitKibPerSec: 1500,
    downloadLimitKibPerSec: 3000,
  });

  assert.equal(applied.uploadLimitKibPerSec, 1500);
  assert.equal(applied.downloadLimitKibPerSec, 3000);
  assert.equal(applied.tuning.uploadLimitKibPerSec, 1500);
  assert.equal(applied.tuning.downloadLimitKibPerSec, 3000);
  assert.equal(engine.tg.tuning.uploadLimitKibPerSec, 1500);
  assert.equal(engine.tg.tuning.downloadLimitKibPerSec, 3000);
  assert.equal(pool._gate.byteBucket.limitKibPerSec, 1500);
  assert.equal(downloadBucket.limitKibPerSec, 3000);

  // Negativo deve clampar para 0 (ilimitado) e aplicar a quente.
  const reset = await optsManager.apply({
    tuning: { uploadLimitKibPerSec: -20, downloadLimitKibPerSec: 0 },
  });
  assert.equal(reset.uploadLimitKibPerSec, 0);
  assert.equal(reset.downloadLimitKibPerSec, 0);
  assert.equal(pool._gate.byteBucket.limitKibPerSec, 0);
  assert.equal(downloadBucket.limitKibPerSec, 0);

  const lastSaved = savedConfigs[savedConfigs.length - 1];
  assert.equal(lastSaved.uploadLimitKibPerSec, 0);
  assert.equal(lastSaved.downloadLimitKibPerSec, 0);
});

test('IPC opcoes e salvarOpcoes expoem e atualizam uploadLimitKibPerSec e downloadLimitKibPerSec', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tv-rate-limit-ipc-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: () => {},
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  const handlers = new Map();
  const fakeIpc = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: () => {},
    removeListener: () => {},
  };

  setupIpcHandlers(
    fakeIpc,
    engine,
    { openMountPoint: async () => ({}), openDriveFile: async () => ({}), openDriveFolder: async () => ({}) },
    { setEnabled: () => {}, isEnabled: () => false },
    { getLegacyUserDataPath: () => null, getCfApiRuntime: () => null },
  );

  const initial = await handlers.get('opcoes')({});
  assert.equal(initial.ok, true);
  assert.equal(initial.data.uploadLimitKibPerSec, 0);
  assert.equal(initial.data.downloadLimitKibPerSec, 0);

  const updated = await handlers.get('salvarOpcoes')({}, {
    uploadLimitKibPerSec: 512,
    downloadLimitKibPerSec: 2048,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.data.uploadLimitKibPerSec, 512);
  assert.equal(updated.data.downloadLimitKibPerSec, 2048);
  assert.equal(updated.data.tuning.uploadLimitKibPerSec, 512);
  assert.equal(updated.data.tuning.downloadLimitKibPerSec, 2048);
});
