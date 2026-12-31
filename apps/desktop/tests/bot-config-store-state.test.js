'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const CONFIG_STORE = path.resolve(__dirname, '../src/main/config-store.js');

test('config-store preserva enabled, origem e motivo dentro do blob criptografado', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bot-state-'));
  const mockElectron = {
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buffer) => buffer.toString('utf8').replace(/^enc:/, ''),
    },
  };
  const originalLoad = Module._load;
  Module._load = function patched(request) {
    if (request === 'electron') return mockElectron;
    return originalLoad.apply(this, arguments);
  };
  delete require.cache[CONFIG_STORE];
  try {
    const store = require(CONFIG_STORE);
    const file = path.join(userData, 'config.json');
    const bots = [{ id: 'bot-stable', name: 'Bot A', token: '111:SECRET', enabled: false, disabledReason: 'BOT_TOKEN_INVALID', disabledAt: 1234, disabledSource: 'automatic' }];
    store.saveConfig({ file, data: { bots } });
    await store.flushConfigSaves();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.bots, undefined);
    assert.equal(typeof raw.botsEnc, 'string');
    assert.deepEqual(store.loadConfig(file).data.bots, bots);
  } finally {
    Module._load = originalLoad;
    delete require.cache[CONFIG_STORE];
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
