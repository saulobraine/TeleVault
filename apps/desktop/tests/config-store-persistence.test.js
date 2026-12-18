'use strict';
// Regression: session/secret persistence across builds and data-dir recovery.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_STORE = path.join(ROOT, 'src', 'main', 'config-store.js');

async function withMockedElectron(encryptionAvailable, fn) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-userdata-'));
  const mockElectron = {
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buffer) => buffer.toString('utf8').replace(/^enc:/, ''),
    },
  };
  const origLoad = Module._load;
  Module._load = function patched(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  delete require.cache[CONFIG_STORE];
  try {
    return await fn({ userData, store: require(CONFIG_STORE) });
  } finally {
    Module._load = origLoad;
    delete require.cache[CONFIG_STORE];
  }
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('saveConfig criptografa segredos e loadConfig os devolve em claro', async () => {
  await withMockedElectron(true, async ({ store }) => {
    const file = path.join(tempDir('tv-cfg-'), 'config.json');
    store.saveConfig({
      file,
      data: { apiId: '123', apiHash: 'abc', session: 'sess', masterKey: 'key', webdavToken: 'tok', autoMount: true },
    });
    await store.flushConfigSaves();

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.apiHash, undefined, 'apiHash não pode ficar em texto puro');
    assert.equal(raw.masterKey, undefined, 'masterKey não pode ficar em texto puro');
    assert.equal(typeof raw.sessionEnc, 'string');
    assert.equal(raw.autoMount, true, 'config não-secreta permanece legível');

    const loaded = store.loadConfig(file);
    assert.equal(loaded.data.apiHash, 'abc');
    assert.equal(loaded.data.session, 'sess');
    assert.equal(loaded.data.masterKey, 'key');
    assert.equal(loaded.data.webdavToken, 'tok');
    assert.equal(loaded.data.sessionEnc, undefined, 'campo Enc não vaza para a config em memória');
  });
});

test('loadConfig preserva blob cifrado quando safeStorage ainda não está disponível', async () => {
  await withMockedElectron(false, async ({ store }) => {
    const file = path.join(tempDir('tv-cfg-'), 'config.json');
    const blob = Buffer.from('enc:legacysession', 'utf8').toString('base64');
    fs.writeFileSync(file, JSON.stringify({ apiId: '27483716', sessionEnc: blob }));

    const loaded = store.loadConfig(file);
    assert.equal(loaded.data.session, undefined, 'sem DPAPI o segredo não pode ser inventado');
    assert.equal(loaded.data.sessionEnc, blob, 'o blob precisa sobreviver para uma tentativa futura');

    store.saveConfig({ file, data: loaded.data });
    await store.flushConfigSaves();
    const rewritten = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rewritten.sessionEnc, blob, 'gravar sem DPAPI não pode destruir a sessão salva');
  });
});

test('saveConfig nunca grava masterKey em texto puro', async () => {
  await withMockedElectron(false, async ({ store }) => {
    const file = path.join(tempDir('tv-cfg-'), 'config.json');
    store.saveConfig({ file, data: { masterKey: 'super-secret', apiId: '1' } });
    await store.flushConfigSaves();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.masterKey, undefined);
    assert.equal(raw.apiId, '1');
  });
});

test('recoverLegacyDataDir copia TeleVault/ de volta para dados/ sem sobrescrever', () => {
  withMockedElectron(true, ({ userData, store }) => {
    const legacyDir = path.join(userData, 'TeleVault');
    const targetDir = path.join(userData, 'dados');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), JSON.stringify({ apiId: '2' }));
    fs.writeFileSync(path.join(legacyDir, 'indice.json'), JSON.stringify({ nodes: {} }));
    fs.writeFileSync(path.join(targetDir, 'config.json'), JSON.stringify({ apiId: '1' }));

    const recovered = store.recoverLegacyDataDir(userData);

    assert.deepEqual(recovered, ['indice.json'], 'config.json existente não deve ser sobrescrito');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')), { apiId: '1' });
    assert.ok(fs.existsSync(path.join(targetDir, 'indice.json')));
  });
});
