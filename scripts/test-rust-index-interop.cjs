'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'shared/interop-fixture.json'), 'utf8'));
const masterKey = Buffer.from(fixture.constants.masterKeyB64, 'base64');
const { IndexPayloadCipher } = require(path.join(root, 'apps/desktop/src/crypto.js'));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-rust-index-'));
const rawPath = path.join(tempDir, 'rust-index.bin');
const compressedPath = path.join(tempDir, 'rust-index-compressed.bin');
const tsRawPath = path.join(tempDir, 'ts-index.bin');
const tsCompressedPath = path.join(tempDir, 'ts-index-compressed.bin');
try {
  const expectedCompressed = { ...fixture.index.json, padding: 'teleVault-index-compression-interop-'.repeat(4_000) };
  fs.writeFileSync(tsRawPath, IndexPayloadCipher.encryptIndexPayload(masterKey, fixture.index.json));
  fs.writeFileSync(tsCompressedPath, IndexPayloadCipher.encryptIndexPayload(masterKey, expectedCompressed));
  const cargo = spawnSync('cargo', ['run', '-p', 'televault-core', '--example', 'index-interop', '--', rawPath, compressedPath, tsRawPath, tsCompressedPath], { cwd: root, encoding: 'utf8' });
  if (cargo.status !== 0) throw new Error('Rust interop example failed:\n' + cargo.stdout + '\n' + cargo.stderr);
  const rawActual = IndexPayloadCipher.decryptIndexPayload(masterKey, fs.readFileSync(rawPath));
  assert.deepEqual(rawActual, fixture.index.json, 'TypeScript must open Rust-generated raw TVLT1');
  const compressedActual = IndexPayloadCipher.decryptIndexPayload(masterKey, fs.readFileSync(compressedPath));
  assert.deepEqual(compressedActual, expectedCompressed, 'TypeScript must open Rust-generated TVLZ1 TVLT1');
  process.stdout.write('PASS: bidirectional TypeScript/Rust TVLT1 and TVLZ1 interoperability.\n');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}