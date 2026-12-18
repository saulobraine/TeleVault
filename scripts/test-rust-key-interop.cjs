'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'shared/interop-fixture.json'), 'utf8'));
const masterKey = Buffer.from(fixture.constants.masterKeyB64, 'base64');
const vault = {
  v: 1,
  salt: fixture.scrypt.saltB64,
  scryptParams: { N: 32768, r: 8, p: 1 },
  keyCheck: fixture.keyCheck,
  updatedAt: 1700000000000,
};
const password = 'TeleVault interop password';
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-rust-key-'));
const rustPlain = path.join(tempDir, 'rust-plain.json');
const rustEncrypted = path.join(tempDir, 'rust-encrypted.json');
const tsPlain = path.join(tempDir, 'ts-plain.json');
const tsEncrypted = path.join(tempDir, 'ts-encrypted.json');
(async () => {
  try {
    const { exportVaultKeyPayload, importVaultKeyPayload } = require(path.join(root, 'apps/desktop/src/crypto.js'));
    fs.writeFileSync(tsPlain, await exportVaultKeyPayload(masterKey, vault));
    fs.writeFileSync(tsEncrypted, await exportVaultKeyPayload(masterKey, vault, password));
    const cargo = spawnSync('cargo', [
      'run', '-p', 'televault-core', '--example', 'key-export-interop', '--',
      rustPlain, rustEncrypted, tsPlain, tsEncrypted, password,
    ], { cwd: root, encoding: 'utf8' });
    if (cargo.status !== 0) throw new Error('Rust TVKEY1 interop failed:\n' + cargo.stdout + '\n' + cargo.stderr);
    for (const [file, encrypted] of [[rustPlain, false], [rustEncrypted, true]]) {
      const imported = await importVaultKeyPayload(fs.readFileSync(file), encrypted ? password : undefined);
      assert.deepEqual(imported.masterKey, masterKey);
      assert.deepEqual(imported.vault, vault);
      assert.equal(imported.encrypted, encrypted);
    }
    process.stdout.write('PASS: bidirectional TypeScript/Rust TVKEY1 plain and password-encrypted interoperability.\n');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
})().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});