'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readInstalledProfileReadOnly } = require('../src/cfapi/sync-profile-read');
const { baseIndexFileName } = require('../src/brand');
const cryptoMod = require('../src/crypto');

function makeProfile(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-profile-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const KEY = Buffer.alloc(32, 7);

function baseConfig(overrides = {}) {
  return {
    apiId: 12345,
    apiHash: 'hash-plain',
    session: 'session-plain',
    masterKey: KEY.toString('base64'),
    channel: { id: '777', hash: '888' },
    syncRootPath: 'C:\\SyncRoot',
    ...overrides,
  };
}

test('reads a plaintext fixture profile read-only and returns credentials', async () => {
  const dir = makeProfile({ 'config.json': baseConfig() });
  try {
    const before = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
    const result = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(result.ok, true);
    assert.equal(result.apiId, 12345);
    assert.equal(result.apiHash, 'hash-plain');
    assert.ok(result.masterKey.equals(KEY));
    assert.deepEqual(result.channel, { id: '777', hash: '888' });
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), before, 'profile must not be mutated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decrypts safeStorage-protected secrets via the injected decryptor only', async () => {
  const dir = makeProfile({
    'config.json': {
      apiId: 1,
      sessionEnc: 'enc-session',
      apiHashEnc: 'enc-hash',
      masterKeyEnc: 'enc-key',
      channel: { id: '7', hash: '8' },
    },
  });
  try {
    const seen = [];
    const decrypt = (value) => {
      seen.push(value);
      if (value === 'enc-session') return 'session-plain';
      if (value === 'enc-hash') return 'hash-plain';
      if (value === 'enc-key') return KEY.toString('base64');
      return null;
    };
    const result = await readInstalledProfileReadOnly(dir, { decryptProtected: decrypt });
    assert.equal(result.ok, true);
    assert.equal(result.session, 'session-plain');
    assert.equal(result.apiHash, 'hash-plain');
    assert.ok(result.masterKey.equals(KEY));
    assert.deepEqual(seen.sort(), ['enc-hash', 'enc-key', 'enc-session']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a protected secret with no decryptor (or a failed decrypt) fails closed, no plaintext fallback', async () => {
  const dir = makeProfile({
    'config.json': { apiId: 1, sessionEnc: 'enc-session', channel: { id: '7', hash: '8' } },
  });
  try {
    const none = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'config-protected-secret-undecryptable');
    const failing = await readInstalledProfileReadOnly(dir, { decryptProtected: () => { throw new Error('dpapi'); } });
    // A throwing decryptor is treated as undecryptable (caught, fail closed).
    assert.equal(failing.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keyCheck mismatch in the profile fails closed', async () => {
  const otherKey = Buffer.alloc(32, 9);
  const dir = makeProfile({
    'config.json': baseConfig({ vault: { keyCheck: cryptoMod.createKeyCheck(otherKey) } }),
  });
  try {
    const result = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'profile-credentials-incomplete');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('indice base com hardlink (nlink>1) falha fechado e nao e lido', async () => {
  const baseIndex = { nodes: [{ path: '/a.txt', type: 'file', size: 1, parts: [], mtime: 1 }], meta: {}, rev: 1 };
  const dir = makeProfile({ 'config.json': baseConfig(), [baseIndexFileName]: baseIndex });
  try {
    const okResult = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(okResult.ok, true);
    assert.ok(okResult.baseIndex, 'sem hardlink o indice base e lido');

    fs.linkSync(path.join(dir, baseIndexFileName), path.join(dir, 'indice-base-link.json'));
    const linkedResult = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(linkedResult.ok, true, 'config continua legivel');
    assert.equal(linkedResult.baseIndex, null, 'indice com hardlink nao pode ser lido');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config com hardlink (nlink>1) falha fechado sem ler credenciais', async () => {
  const dir = makeProfile({ 'config.json': baseConfig() });
  try {
    fs.linkSync(path.join(dir, 'config.json'), path.join(dir, 'config-link.json'));
    const result = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'config-read-failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects non-absolute and UNC profile paths before reading', async () => {
  assert.equal((await readInstalledProfileReadOnly('relative/path', { decryptProtected: () => null })).ok, false);
  assert.equal((await readInstalledProfileReadOnly('\\\\server\\share', { decryptProtected: () => null })).reason, 'explicit-absolute-local-profile-required');
  assert.equal((await readInstalledProfileReadOnly(path.join(os.tmpdir(), 'missing-profile-x'), { decryptProtected: () => null })).reason, 'config-read-failed');
});
