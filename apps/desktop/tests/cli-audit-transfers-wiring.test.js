'use strict';
// Ciclo 09:51 — ligacao perfil -> HeadlessUploadFactoryOptions.transfersSimultaneas.
// Fonte legitima EXISTENTE: campo transfersSimultaneas (fallback tuning.transfers)
// do config.json do perfil instalado, ja lido read-only pelo helper/producer.
// TEMP+fakes only; nenhum spawn de helper real, nenhum perfil real.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const KEY_B64 = crypto.randomBytes(32).toString('base64');
const BASE_PAYLOAD = {
  apiId: 7, apiHash: 'h', session: 's',
  channel: { id: '1', hash: '2' }, masterKeyBase64: KEY_B64,
  syncRootPath: 'C:\\Root', baseIndex: null, localIndex: null,
};

test('producer readProfilePayload transporta transfersSimultaneas do config', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readProfilePayload } = require('../src/main/profile-read-electron');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-transfers-prod-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      apiId: 7, apiHash: 'h', session: 's',
      channel: { id: '1', hash: '2' }, masterKey: KEY_B64,
      transfersSimultaneas: 9,
    }));
    const outcome = await readProfilePayload(dir, {
      probeSafety: async () => 'safe-local',
      decryptProtected: () => null,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.payload.transfersSimultaneas, 9);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('producer usa tuning.transfers quando transfersSimultaneas ausente (cadeia GUI)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readProfilePayload } = require('../src/main/profile-read-electron');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-transfers-prod2-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      apiId: 7, apiHash: 'h', session: 's',
      channel: { id: '1', hash: '2' }, masterKey: KEY_B64,
      tuning: { transfers: 6 },
    }));
    const outcome = await readProfilePayload(dir, {
      probeSafety: async () => 'safe-local',
      decryptProtected: () => null,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.payload.transfersSimultaneas, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('helper client transporta transfersSimultaneas do payload para creds', async () => {
  const { readInstalledProfileViaHelper } = require('../scripts/profile-helper-client');
  const result = await readInstalledProfileViaHelper({
    electronBinary: 'fake-electron', appEntry: 'fake-main.js', sourceProfile: 'C:\\Profile',
    run: async () => ({
      code: 0, stderr: '',
      stdout: `${JSON.stringify({ ok: true, payload: { ...BASE_PAYLOAD, transfersSimultaneas: 12 } })}\n`,
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.creds.transfersSimultaneas, 12);
});

test('helper client sem o campo no payload: creds.transfersSimultaneas undefined (default silencioso preservado)', async () => {
  const { readInstalledProfileViaHelper } = require('../scripts/profile-helper-client');
  const result = await readInstalledProfileViaHelper({
    electronBinary: 'fake-electron', appEntry: 'fake-main.js', sourceProfile: 'C:\\Profile',
    run: async () => ({
      code: 0, stderr: '',
      stdout: `${JSON.stringify({ ok: true, payload: BASE_PAYLOAD })}\n`,
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.creds.transfersSimultaneas, undefined);
});

test('sync-profile-read transporta transfersSimultaneas do config (cadeia tuning.transfers)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readInstalledProfileReadOnly } = require('../src/cfapi/sync-profile-read');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-transfers-read-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      apiId: 7, apiHash: 'h', session: 's',
      channel: { id: '1', hash: '2' }, masterKey: KEY_B64,
      tuning: { transfers: 3 },
    }));
    const result = await readInstalledProfileReadOnly(dir, {
      decryptProtected: () => null,
      probeSafety: async () => 'safe-local',
    });
    assert.equal(result.ok, true, JSON.stringify(result.reason));
    assert.equal(result.transfersSimultaneas, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
