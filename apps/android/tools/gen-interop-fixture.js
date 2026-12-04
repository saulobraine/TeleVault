'use strict';
// Generates the cross-implementation known-answer fixture the Android JVM tests
// consume. Runs the REAL desktop crypto (compiled from apps/desktop/src/crypto/*.ts) so the
// Kotlin port is validated byte-for-byte against what the Windows app writes.
//
// Usage: node apps/android/tools/gen-interop-fixture.js
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// From apps/android/tools/ -> monorepo root is ../../..
const root = path.resolve(__dirname, '..', '..', '..');
// Desktop crypto lives in apps/desktop/src/crypto
const VaultCrypto = require(path.join(root, 'apps', 'desktop', 'src', 'crypto')).VaultCrypto;

const b64 = (buf) => Buffer.from(buf).toString('base64');

// Deterministic file key (the point is the KAT, not randomness); the master key
// is the real scrypt output for the fixed password + salt below.
const fileKey = crypto.createHash('sha256').update('televault-interop-filekey').digest();
const scryptSalt = crypto.createHash('sha256').update('televault-interop-salt').digest().subarray(0, 32);
const password = 'correta cavalo bateria grampo';
const fileId = 'televault-test-file-0001';
const partIndex = 0;
const blockIndex = 2;
const plainBlock = Buffer.from('TeleVault interop: o mesmo bloco decifra em Windows e Android. '.repeat(4), 'utf8');

const indexJson = {
  v: 1,
  files: [
    { id: fileId, name: 'relatorio.pdf', size: 1048576, parts: 1, blocks: 1 },
    { id: 'televault-test-file-0002', name: 'foto de férias.jpg', size: 2048, parts: 1, blocks: 1 },
  ],
  note: 'índice criptografado',
};

async function main() {
  const scryptParams = VaultCrypto.DEFAULT_SCRYPT_PARAMS;
  const masterKey = await VaultCrypto.deriveMasterKey(password, scryptSalt, scryptParams);

  const keyCheck = VaultCrypto.createKeyCheck(masterKey);
  const wrapped = VaultCrypto.wrapFileKey(masterKey, fileKey, fileId);
  const indexPayload = VaultCrypto.encryptIndexPayload(masterKey, indexJson);
  const encBlock = VaultCrypto.encryptBlock(fileKey, plainBlock, { fileId, partIndex, blockIndex });

  const fixture = {
    generatedBy: 'apps/android/tools/gen-interop-fixture.js',
    constants: {
      masterKeyB64: b64(masterKey),
      fileKeyB64: b64(fileKey),
      fileId,
      plainBlockB64: b64(plainBlock),
      partIndex,
      blockIndex,
    },
    scrypt: {
      password,
      saltB64: b64(scryptSalt),
      N: scryptParams.N,
      r: scryptParams.r,
      p: scryptParams.p,
      derivedKeyB64: b64(masterKey),
    },
    keyCheck,
    wrappedFileKey: wrapped,
    index: { payloadB64: b64(indexPayload), json: indexJson, jsonText: JSON.stringify(indexJson) },
    block: { encB64: b64(encBlock) },
  };

  // Write to Android app assets
  const outAndroid = path.join(root, 'apps', 'android', 'app', 'src', 'main', 'assets', 'interop-fixture.json');
  fs.mkdirSync(path.dirname(outAndroid), { recursive: true });
  fs.writeFileSync(outAndroid, JSON.stringify(fixture, null, 2) + '\n');
  process.stdout.write(`wrote ${outAndroid}\n`);

  // Also write to shared/ for cross-platform reference
  const outShared = path.join(root, 'shared', 'interop-fixture.json');
  fs.mkdirSync(path.dirname(outShared), { recursive: true });
  fs.writeFileSync(outShared, JSON.stringify(fixture, null, 2) + '\n');
  process.stdout.write(`wrote ${outShared}\n`);
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
  process.exit(1);
});