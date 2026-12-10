'use strict';
// Boot fail-closed probe (2026-12-09): corrupted profile config in TEMP must
// produce a named { ok: false, reason } with no absolute path and no partial
// state written. The reader already absorbs a throwing decryptor into
// 'config-read-failed' (cfapi-sync-profile-read.test.js); a throwing
// probeSafety must fail closed the same way instead of escaping the result
// union raw (sync-headless-runtime.ts:814 awaits it unwrapped).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readInstalledProfileReadOnly } = require('../src/cfapi/sync-profile-read');

function makeProfile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-profile-failclosed-'));
  if (content !== null) {
    fs.writeFileSync(path.join(dir, 'config.json'), content);
  }
  return dir;
}

test('probeSafety que lanca vira ok:false nomeado, sem propagar throw nem caminho', async () => {
  const dir = makeProfile(JSON.stringify({
    apiId: 1,
    apiHash: 'h',
    session: 's',
    masterKey: Buffer.alloc(32, 7).toString('base64'),
    channel: { id: '7', hash: '8' },
  }));
  try {
    const probeSafety = async () => {
      throw new Error('EPERM: probe falhou em C:\\Users\\testuser\\segredo\\profile');
    };
    const result = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null, probeSafety });
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0, 'falha precisa de nome');
    assert.ok(!JSON.stringify(result).includes('segredo'), 'caminho absoluto nao pode vazar no resultado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSON invalido e campos faltando falham fechado, nomeados e sem escrita', async () => {
  const cases = [
    ['{oops nao e json', 'config-read-failed'],
    [JSON.stringify({ apiId: 12345 }), 'profile-credentials-incomplete'],
    ['{}', 'profile-credentials-incomplete'],
  ];
  for (const [content, expectedReason] of cases) {
    const dir = makeProfile(content);
    try {
      const before = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
      const result = await readInstalledProfileReadOnly(dir, { decryptProtected: () => null });
      assert.equal(result.ok, false);
      assert.equal(result.reason, expectedReason);
      assert.ok(!JSON.stringify(result).includes(dir), 'resultado nao pode carregar o caminho absoluto');
      assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), before, 'config nao pode ser reescrita');
      assert.deepEqual(fs.readdirSync(dir), ['config.json'], 'nenhum estado parcial pode aparecer');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
