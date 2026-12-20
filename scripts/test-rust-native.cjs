'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'shared/interop-fixture.json'), 'utf8'));
const { loadRustCore } = require(path.join(root, 'apps/desktop/src/native/rust-core.js'));
const cryptoMod = require(path.join(root, 'apps/desktop/src/crypto.js'));

async function main() {
  const native = loadRustCore();
  assert.equal(typeof native.coreVersion, 'string');
  assert.equal(native.generateFileKey().length, 32);
  const masterKey = Buffer.from(fixture.constants.masterKeyB64, 'base64');
  const fileKey = Buffer.from(fixture.constants.fileKeyB64, 'base64');
  const salt = Buffer.from(fixture.scrypt.saltB64, 'base64');
  const derived = await native.deriveMasterKey(
    Buffer.from(fixture.scrypt.password, 'utf8'),
    salt,
    fixture.scrypt.N,
    fixture.scrypt.r,
    fixture.scrypt.p,
  );
  assert.deepEqual(derived, masterKey, 'N-API scrypt output must match shared fixture');

  const keyCheck = JSON.parse(native.createKeyCheck(masterKey));
  assert.equal(native.verifyKeyCheck(masterKey, JSON.stringify(keyCheck)), true);
  assert.equal(native.verifyKeyCheck(Buffer.alloc(32), JSON.stringify(keyCheck)), false);

  const fileId = fixture.constants.fileId;
  const wrapped = JSON.parse(native.wrapFileKey(masterKey, fileKey, fileId));
  assert.deepEqual(native.unwrapFileKey(masterKey, JSON.stringify(wrapped), fileId), fileKey);
  assert.throws(() => native.unwrapFileKey(masterKey, JSON.stringify(wrapped), fileId + '-wrong'));

  const plaintext = Buffer.from(fixture.constants.plainBlockB64, 'base64');
  const metadata = {
    fileId,
    partIndex: fixture.constants.partIndex,
    blockIndex: fixture.constants.blockIndex,
    plainLen: plaintext.length,
  };
  const encryptedBlock = native.encryptBlock(fileKey, plaintext, JSON.stringify(metadata));
  assert.deepEqual(native.decryptBlock(fileKey, encryptedBlock, JSON.stringify(metadata)), plaintext);
  const desktopFixtureBlock = Buffer.from(fixture.block.encB64, 'base64');
  assert.deepEqual(native.decryptBlock(fileKey, desktopFixtureBlock, JSON.stringify(metadata)), plaintext);
  const desktopBlock = cryptoMod.encryptBlock(fileKey, plaintext, metadata);
  assert.deepEqual(native.decryptBlock(fileKey, desktopBlock, JSON.stringify(metadata)), plaintext);
  const tamperedBlock = Buffer.from(encryptedBlock);
  tamperedBlock[tamperedBlock.length - 1] ^= 1;
  assert.throws(() => native.decryptBlock(fileKey, tamperedBlock, JSON.stringify(metadata)));

  const indexJson = Buffer.from(fixture.index.jsonText, 'utf8');
  const encryptedIndex = await native.encryptIndexPayload(masterKey, indexJson);
  assert.deepEqual(
    JSON.parse((await native.decryptIndexPayload(masterKey, encryptedIndex)).toString('utf8')),
    fixture.index.json,
  );
  assert.deepEqual(await cryptoMod.decryptIndexPayloadAsync(masterKey, encryptedIndex), fixture.index.json);
  const desktopIndex = await cryptoMod.encryptIndexPayloadAsync(masterKey, fixture.index.json);
  assert.deepEqual(
    JSON.parse((await native.decryptIndexPayload(masterKey, desktopIndex)).toString('utf8')),
    fixture.index.json,
  );

  const vault = {
    v: 1,
    salt: fixture.scrypt.saltB64,
    scryptParams: { N: fixture.scrypt.N, r: fixture.scrypt.r, p: fixture.scrypt.p },
    keyCheck,
  };
  const exported = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault), 'native smoke password');
  const imported = await native.importVaultKeyPayload(Buffer.from(exported), 'native smoke password');
  assert.deepEqual(imported.masterKey, masterKey);
  assert.deepEqual(JSON.parse(imported.vaultJson), vault);
  assert.equal(imported.encrypted, true);
  await assert.rejects(native.importVaultKeyPayload(Buffer.from(exported), 'wrong password'));
  const plainExport = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault));
  const plainImport = await native.importVaultKeyPayload(Buffer.from(plainExport));
  assert.deepEqual(plainImport.masterKey, masterKey);
  assert.equal(plainImport.encrypted, false);

  const desktopExport = await cryptoMod.exportVaultKeyPayload(masterKey, vault, 'desktop native parity password');
  const rustImportsDesktop = await native.importVaultKeyPayload(Buffer.from(desktopExport), 'desktop native parity password');
  assert.deepEqual(rustImportsDesktop.masterKey, masterKey);
  const rustExport = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault), 'rust desktop parity password');
  const desktopImportsRust = await cryptoMod.importVaultKeyPayload(Buffer.from(rustExport), 'rust desktop parity password');
  assert.deepEqual(desktopImportsRust.masterKey, masterKey);

  const runtime = new native.NativeRuntime();
  assert.equal(await runtime.status(), 'stopped');
  await runtime.start();
  assert.equal(await runtime.status(), 'running');
  await runtime.stop();
  assert.equal(await runtime.status(), 'stopped');

  const transferControl = new native.NativeTransferControl();
  assert.equal(transferControl.isCancelled(), false);
  await transferControl.waitUntilRunning();
  transferControl.pause();
  let resumed = false;
  const pausedWaiter = transferControl.waitUntilRunning().then(() => { resumed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resumed, false, 'paused native control must block transport workers');
  transferControl.resume();
  await pausedWaiter;
  assert.equal(resumed, true, 'resume must wake native transport workers');
  transferControl.pause();
  transferControl.cancel();
  assert.equal(transferControl.isCancelled(), true);
  await assert.rejects(transferControl.waitUntilRunning(), /cancel/i);
  assert.throws(() => transferControl.resume(), /cancel/i);
  assert.throws(() => transferControl.pause(), /cancel/i);

  let activeTransportCalls = 0;
  let maxActiveTransportCalls = 0;
  const transportBridge = new native.NativeTransportBridge(async (requestJson) => {
    activeTransportCalls += 1;
    maxActiveTransportCalls = Math.max(maxActiveTransportCalls, activeTransportCalls);
    try {
      const request = JSON.parse(requestJson);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return JSON.stringify({ ok: true, confirmedBytes: request.totalBytes });
    } finally {
      activeTransportCalls -= 1;
    }
  });
  const transportResults = await Promise.all(
    [128, 256, 512].map((totalBytes) => transportBridge.execute(JSON.stringify({ totalBytes }))),
  );
  assert.deepEqual(
    transportResults.map((result) => JSON.parse(result).confirmedBytes),
    [128, 256, 512],
  );
  assert.equal(maxActiveTransportCalls, 1, 'native transport bridge must serialize callbacks');
  await assert.rejects(
    transportBridge.execute('[]'),
    /JSON object/i,
    'transport bridge must reject invalid request envelopes',
  );
  const rejectingBridge = new native.NativeTransportBridge(async () => {
    throw new Error('native transport callback rejection');
  });
  await assert.rejects(
    rejectingBridge.execute(JSON.stringify({ totalBytes: 1 })),
    /native transport callback rejection/i,
  );

  process.stdout.write('PASS: Rust Core N-API load, crypto parity, TVKEY1, runtime lifecycle, transfer control and async transport bridge.\n');
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
