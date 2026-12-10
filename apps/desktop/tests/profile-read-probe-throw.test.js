'use strict';
// Red for the pre-existing fail-closed gap: a throwing probeSafety must become
// a named { ok: false, reason } in BOTH readers, never an escaping exception
// carrying an absolute path. sync-headless-runtime.ts:814 awaits
// readInstalledProfileReadOnly unwrapped, so a raw throw bypasses the union.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readProfilePayload } = require('../src/main/profile-read-electron');
const { readInstalledProfileReadOnly } = require('../src/cfapi/sync-profile-read');

const SECRET_PATH = 'C:\\Users\\testuser\\segredo\\profile';

function plainConfig(overrides = {}) {
  return {
    apiId: 4242, apiHash: 'h', session: 's',
    masterKey: Buffer.alloc(32, 7).toString('base64'),
    channel: { id: '1', hash: '2' }, syncRootPath: 'C:\\Root', ...overrides,
  };
}

function makeProfile(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-probe-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const throwingProbe = async () => {
  throw new Error(`EPERM: probe falhou em ${SECRET_PATH}`);
};

function assertNamedNoLeak(result, dir) {
  assert.equal(result.ok, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0, 'falha precisa de nome');
  assert.ok(!JSON.stringify(result).includes('segredo'), 'caminho absoluto nao pode vazar');
  assert.ok(!JSON.stringify(result).includes(dir), 'dataDir nao pode vazar');
}

test('probeSafety que lanca no dataDir vira ok:false nomeado (headless)', async () => {
  const dir = makeProfile({ 'config.json': plainConfig() });
  try {
    const result = await readInstalledProfileReadOnly(dir, {
      decryptProtected: () => null,
      probeSafety: throwingProbe,
    });
    assertNamedNoLeak(result, dir);
    assert.equal(result.reason, 'profile-not-safe-local');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeSafety que lanca no dataDir vira ok:false nomeado (helper Electron)', async () => {
  const dir = makeProfile({ 'config.json': plainConfig() });
  try {
    const result = await readProfilePayload(dir, {
      decryptProtected: () => null,
      probeSafety: throwingProbe,
    });
    assertNamedNoLeak(result, dir);
    assert.equal(result.reason, 'source-profile-not-safe-local');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeSafety que lanca so no configPath vira ok:false nomeado nos dois', async () => {
  const dir = makeProfile({ 'config.json': plainConfig() });
  try {
    const probe = async (target) => {
      if (target.endsWith('config.json')) throw new Error(`EPERM em ${SECRET_PATH}`);
      return 'safe-local';
    };
    const a = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null, probeSafety: probe });
    assertNamedNoLeak(a, dir);
    assert.equal(a.reason, 'config-not-safe-local');
    const b = await readProfilePayload(dir, { decryptProtected: () => null, probeSafety: probe });
    assertNamedNoLeak(b, dir);
    assert.equal(b.reason, 'config-missing-or-unsafe');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeSafety que lanca so no indice nao derruba profile valido (indice vira null)', async () => {
  const dir = makeProfile({
    'config.json': plainConfig(),
    'indice-base.json': { rev: 3, nodes: [], meta: {} },
    'indice.json': { rev: 9, nodes: [], meta: {} },
  });
  try {
    const probe = async (target) => {
      if (target.endsWith('.json') && !target.endsWith('config.json')) {
        throw new Error(`EPERM em ${SECRET_PATH}`);
      }
      return 'safe-local';
    };
    const a = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null, probeSafety: probe });
    assert.equal(a.ok, true);
    assert.equal(a.baseIndex, null);
    const b = await readProfilePayload(dir, { decryptProtected: () => null, probeSafety: probe });
    assert.equal(b.ok, true);
    assert.equal(b.payload.baseIndex, null);
    assert.equal(b.payload.localIndex, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeSafety sincrona que lanca (nao async) tambem falha fechado nomeado', async () => {
  const dir = makeProfile({ 'config.json': plainConfig() });
  try {
    const syncThrow = () => { throw new Error(`EPERM em ${SECRET_PATH}`); };
    const a = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null, probeSafety: syncThrow });
    assertNamedNoLeak(a, dir);
    const b = await readProfilePayload(dir, { decryptProtected: () => null, probeSafety: syncThrow });
    assertNamedNoLeak(b, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regresao nlink intacta: config com hardlink segue fail-closed apos o safe()', async () => {
  const dir = makeProfile({ 'config.json': plainConfig() });
  try {
    fs.linkSync(path.join(dir, 'config.json'), path.join(dir, 'alias.json'));
    assert.equal(fs.lstatSync(path.join(dir, 'config.json')).nlink, 2);
    const probe = async () => 'safe-local';
    const a = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null, probeSafety: probe });
    assert.equal(a.ok, false);
    assert.equal(a.reason, 'config-read-failed');
    const b = await readProfilePayload(dir, { decryptProtected: () => null, probeSafety: probe });
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'config-missing-or-unsafe');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

