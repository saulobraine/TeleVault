'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  defaultUserDataDir,
  resolveInstalledDataDir,
  readInstalledProfileViaHelper,
} = require('../scripts/profile-helper-client');
const brand = require('../src/brand');

test('defaultUserDataDir mirrors the installed Electron layout per platform', () => {
  const win = defaultUserDataDir('win32');
  assert.ok(win === null || win.endsWith(path.join('', brand.appName)));
  const mac = defaultUserDataDir('darwin');
  assert.ok(mac.includes('Application Support') && mac.endsWith(brand.appName));
  const linux = defaultUserDataDir('linux');
  assert.ok(linux.endsWith(brand.appName));
});

test('resolveInstalledDataDir honors portable override and appends dados', () => {
  assert.equal(resolveInstalledDataDir(undefined, 'D:\\Portable'), path.join('D:\\Portable', brand.dataFolderName));
  assert.equal(resolveInstalledDataDir('C:\\Users\\x\\AppData\\Roaming\\TeleVault'), path.join('C:\\Users\\x\\AppData\\Roaming\\TeleVault', brand.dataFolderName));
  assert.equal(resolveInstalledDataDir(null), null);
});

test('readInstalledProfileViaHelper parses a valid helper payload', async () => {
  const key = Buffer.alloc(32, 5).toString('base64');
  const result = await readInstalledProfileViaHelper({
    electronBinary: 'electron', appEntry: 'main.js', sourceProfile: 'C:\\Profile',
    run: async () => ({
      code: 0,
      stdout: `${JSON.stringify({ ok: true, payload: { apiId: 7, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' }, masterKeyBase64: key, syncRootPath: 'C:\\Root', baseIndex: null } })}\n`,
      stderr: '',
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.creds.apiId, 7);
  assert.ok(result.creds.masterKey.equals(Buffer.from(key, 'base64')));
  assert.equal(result.creds.dataDir, 'C:\\Profile');
});

test('readInstalledProfileViaHelper fails closed on blocked, bad-json, or missing payload', async () => {
  const blocked = await readInstalledProfileViaHelper({
    electronBinary: 'e', appEntry: 'm', sourceProfile: 'p',
    run: async () => ({ code: 0, stdout: `${JSON.stringify({ ok: false, reason: 'protected-secret-undecryptable' })}\n`, stderr: '' }),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'protected-secret-undecryptable');

  const bad = await readInstalledProfileViaHelper({
    electronBinary: 'e', appEntry: 'm', sourceProfile: 'p',
    run: async () => ({ code: 0, stdout: 'not json\n', stderr: '' }),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'profile-helper-bad-json');

  const nonzero = await readInstalledProfileViaHelper({
    electronBinary: 'e', appEntry: 'm', sourceProfile: 'p',
    run: async () => ({ code: 2, stdout: '', stderr: 'boom' }),
  });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.reason, 'profile-helper-failed');
});

test('readInstalledProfileViaHelper rejeita stdout acima do teto com razao tipada em vez de truncar', async () => {
  const oversizedStdout = 'x'.repeat(129 * 1024 * 1024 + 1);
  const result = await readInstalledProfileViaHelper({
    electronBinary: 'e', appEntry: 'm', sourceProfile: 'p',
    run: async () => ({ code: 0, stdout: oversizedStdout, stderr: '' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'profile-helper-too-large');
});

test('readInstalledProfileViaHelper recebe payload com indice grande via spawn real sem truncar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ph-big-'));
  try {
    const key = Buffer.alloc(32, 9).toString('base64');
    const padding = 'y'.repeat(2 * 1024 * 1024);
    const helperScript = path.join(dir, 'fake-helper.js');
    fs.writeFileSync(helperScript, `
      const payload = {
        apiId: 7, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' },
        masterKeyBase64: '${key}', syncRootPath: 'C:\\Root',
        baseIndex: { nodes: [{ path: '/' + '${padding}', type: 'file' }], meta: {} },
        localIndex: null,
      };
      process.stdout.write(JSON.stringify({ ok: true, payload }) + String.fromCharCode(10));
    `);
    const result = await readInstalledProfileViaHelper({
      electronBinary: process.execPath, appEntry: helperScript, sourceProfile: 'C:\\Profile',
    });
    assert.equal(result.ok, true, `payload grande deveria chegar inteiro; reason=${result.reason}`);
    assert.ok(result.creds.baseIndex.nodes[0].path.length > 2 * 1024 * 1024);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readInstalledProfileViaHelper rejects an incomplete payload (short key)', async () => {
  const result = await readInstalledProfileViaHelper({
    electronBinary: 'e', appEntry: 'm', sourceProfile: 'p',
    run: async () => ({ code: 0, stdout: `${JSON.stringify({ ok: true, payload: { apiId: 7, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' }, masterKeyBase64: Buffer.alloc(4).toString('base64') } })}\n`, stderr: '' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'profile-helper-incomplete');
});
