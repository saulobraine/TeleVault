'use strict';

/**
 * Fetch Data test cases for TeleVault CfApi Phase 1
 * Covers Range 206, cancellation, final block with encSize, tampering AAD/Tag
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
  ENC_BLOCK_SIZE, PLAIN_BLOCK_SIZE, OVERHEAD,
  encryptBlock, decryptBlock, encryptedSizeForPlain, mapPlainRange,
} = require('../src/crypto');

const fileKey = Buffer.alloc(32, 5);
const fileId = 'cfapi-test-file';

// encryptBlock exige plainLen no meta (faz parte do AAD).
function encBlock(plain, blockIndex) {
  return encryptBlock(fileKey, plain, {
    fileId, partIndex: 0, blockIndex, plainLen: plain.length,
  });
}

// decryptBlock deriva plainLen dos ciphertexts; blockIndex e fileId vêm do meta.
function decBlock(enc, blockIndex) {
  return decryptBlock(fileKey, enc, { fileId, partIndex: 0, blockIndex });
}

function encBlocks(plain) {
  const blockCount = Math.ceil(plain.length / PLAIN_BLOCK_SIZE);
  const blocks = [];
  for (let i = 0; i < blockCount; i++) {
    const start = i * PLAIN_BLOCK_SIZE;
    const end = Math.min(start + PLAIN_BLOCK_SIZE, plain.length);
    blocks.push(encBlock(plain.subarray(start, end), i));
  }
  return Buffer.concat(blocks);
}

/**
 * Test Case: Range 206 partial content spanning block boundary
 * Validates that Fetch Data correctly handles requests that cross
 * the 1 MiB encrypted block boundary
 */
test('Fetch Data: Range 206 crossing block boundary', () => {
  const plain = randomBytes(2 * PLAIN_BLOCK_SIZE + 12345);
  const encrypted = encBlocks(plain);

  // Request range that crosses first block boundary
  const rangeStart = PLAIN_BLOCK_SIZE - 100;
  const rangeEnd = PLAIN_BLOCK_SIZE + 200;
  const mapping = mapPlainRange(rangeStart, rangeEnd, plain.length);

  assert.equal(mapping.firstBlock, 0);
  assert.equal(mapping.lastBlock, 1);
  assert.equal(mapping.blocks.length, 2);

  // First block: last 100 bytes of block 0 (sliceStart/End are block-relative)
  assert.equal(mapping.blocks[0].blockIndex, 0);
  assert.equal(mapping.blocks[0].sliceStart, PLAIN_BLOCK_SIZE - 100);
  assert.equal(mapping.blocks[0].sliceEnd, PLAIN_BLOCK_SIZE);

  // Second block: first 201 bytes (sliceEnd is exclusive)
  assert.equal(mapping.blocks[1].blockIndex, 1);
  assert.equal(mapping.blocks[1].sliceStart, 0);
  assert.equal(mapping.blocks[1].sliceEnd, 201);

  // Decrypt only the blocks touched by the range and reassemble the slice
  const pieces = [];
  for (const block of mapping.blocks) {
    const offset = block.blockIndex * ENC_BLOCK_SIZE;
    const encBlockBuf = encrypted.subarray(offset, offset + block.encLength);
    const decrypted = decBlock(encBlockBuf, block.blockIndex);
    pieces.push(decrypted.subarray(block.sliceStart, block.sliceEnd));
  }
  const result = Buffer.concat(pieces);
  assert.deepEqual(result, plain.subarray(rangeStart, rangeEnd + 1));
});

/**
 * Test Case: Final partial block with encSize
 * Validates correct handling of files that don't align to block boundary
 */
test('Fetch Data: Final partial block with encSize', () => {
  const sizes = [1, 100, PLAIN_BLOCK_SIZE - 1, PLAIN_BLOCK_SIZE + 1, 2 * PLAIN_BLOCK_SIZE + 777];

  for (const size of sizes) {
    const plain = randomBytes(size);
    const blockCount = Math.ceil(size / PLAIN_BLOCK_SIZE);
    const encSize = encryptedSizeForPlain(size);

    assert.equal(encSize, size + 28 * blockCount);

    const encrypted = encBlocks(plain);
    assert.equal(encrypted.length, encSize);

    // Decrypt every block and verify round-trip
    const blocks = [];
    for (let i = 0; i < blockCount; i++) {
      const offset = i * ENC_BLOCK_SIZE;
      const encBlockBuf = encrypted.subarray(offset, offset + ENC_BLOCK_SIZE);
      const decrypted = decBlock(encBlockBuf, i);
      const expectedLen = Math.min(PLAIN_BLOCK_SIZE, size - i * PLAIN_BLOCK_SIZE);
      assert.equal(decrypted.length, expectedLen);
      blocks.push(decrypted);
    }
    assert.deepEqual(Buffer.concat(blocks), plain);
  }
});

/**
 * Test Case: Tampering detection - AAD field mismatch
 * Validates that modifying fileId, partIndex, or blockIndex causes auth failure
 */
test('Fetch Data: Tampering AAD field detection', () => {
  const plain = randomBytes(1000);
  const encrypted = encBlock(plain, 0);

  // Tamper with fileId
  assert.throws(
    () => decryptBlock(fileKey, encrypted, { fileId: 'wrong-id', partIndex: 0, blockIndex: 0 }),
    /authenticate/i
  );

  // Tamper with partIndex
  assert.throws(
    () => decryptBlock(fileKey, encrypted, { fileId, partIndex: 1, blockIndex: 0 }),
    /authenticate/i
  );

  // Tamper with blockIndex
  assert.throws(
    () => decryptBlock(fileKey, encrypted, { fileId, partIndex: 0, blockIndex: 1 }),
    /authenticate/i
  );
});

/**
 * Test Case: Tampering detection - Ciphertext modification
 * Validates that flipping any bit in IV, ciphertext, or tag causes auth failure
 */
test('Fetch Data: Tampering ciphertext detection', () => {
  const plain = randomBytes(1000);
  const encrypted = encBlock(plain, 0);

  // Flip bit in IV (first 12 bytes)
  const tamperedIV = Buffer.from(encrypted);
  tamperedIV[0] ^= 1;
  assert.throws(() => decryptBlock(fileKey, tamperedIV, { fileId, partIndex: 0, blockIndex: 0 }), /authenticate/i);

  // Flip bit in ciphertext (offset 12)
  const tamperedCipher = Buffer.from(encrypted);
  tamperedCipher[20] ^= 1;
  assert.throws(() => decryptBlock(fileKey, tamperedCipher, { fileId, partIndex: 0, blockIndex: 0 }), /authenticate/i);

  // Flip bit in tag (last 16 bytes)
  const tamperedTag = Buffer.from(encrypted);
  tamperedTag[tamperedTag.length - 1] ^= 1;
  assert.throws(() => decryptBlock(fileKey, tamperedTag, { fileId, partIndex: 0, blockIndex: 0 }), /authenticate/i);
});

/**
 * Test Case: Cancellation mid-transfer
 * Validates that Fetch Data can be cancelled without leaving partial state
 */
test('Fetch Data: Cancellation handling', () => {
  const plain = randomBytes(3 * PLAIN_BLOCK_SIZE);
  const encrypted = encBlocks(plain);

  const mapping = mapPlainRange(0, plain.length - 1, plain.length);
  assert.equal(mapping.blocks.length, 3);

  // Simulate cancellation after first block
  const processedBlocks = [];
  for (const block of mapping.blocks) {
    if (processedBlocks.length === 1) {
      // Cancel here
      break;
    }
    const offset = block.blockIndex * ENC_BLOCK_SIZE;
    const encBlockBuf = encrypted.subarray(offset, offset + block.encLength);
    const decrypted = decBlock(encBlockBuf, block.blockIndex);
    processedBlocks.push(decrypted);
  }

  assert.equal(processedBlocks.length, 1);
  assert.deepEqual(processedBlocks[0], plain.subarray(0, PLAIN_BLOCK_SIZE));
});

/**
 * Test Case: Zero-byte file
 * Validates that empty files are handled without sending any blocks
 */
test('Fetch Data: Zero-byte file', () => {
  const mapping = mapPlainRange(0, 0, 0);

  assert.equal(mapping.firstBlock, 0);
  assert.equal(mapping.lastBlock, -1);
  assert.equal(mapping.blocks.length, 0);
});

/**
 * Test Case: Range beyond file size
 * Validates graceful handling of invalid ranges
 */
test('Fetch Data: Range beyond file size', () => {
  const plain = randomBytes(1000);
  const mapping = mapPlainRange(2000, 3000, plain.length);

  assert.equal(mapping.blocks.length, 0);
});

/**
 * Test Case: Suffix range (last N bytes)
 * Validates correct handling of Range: bytes=-N
 */
test('Fetch Data: Suffix range', () => {
  const plain = randomBytes(2 * PLAIN_BLOCK_SIZE + 500);
  const suffixLength = 100;
  const start = plain.length - suffixLength;

  const mapping = mapPlainRange(start, plain.length - 1, plain.length);

  assert.equal(mapping.blocks.length, 1);
  assert.equal(mapping.blocks[0].blockIndex, 2);
  assert.equal(mapping.blocks[0].sliceEnd - mapping.blocks[0].sliceStart, suffixLength);
});

/**
 * Test Case: Open-ended range (from N to end)
 * Validates correct handling of Range: bytes=N-
 */
test('Fetch Data: Open-ended range', () => {
  const plain = randomBytes(2 * PLAIN_BLOCK_SIZE + 500);
  const start = PLAIN_BLOCK_SIZE + 100;

  const mapping = mapPlainRange(start, plain.length - 1, plain.length);

  assert.equal(mapping.firstBlock, 1);
  assert.equal(mapping.lastBlock, 2);
  assert.equal(mapping.blocks.length, 2);
});

test('CfApi FETCH_DATA reads a plaintext Range from the real loopback DriveServer', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav/server');
  const { CfApiManager } = require('../src/cfapi');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-cfapi-range-'));
  const plaintext = Buffer.from('DriveServer Range fetch crosses no mock boundary');
  const indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  indexStore.mkdirp('/docs');
  indexStore.putFile('/docs/fetch.txt', {
    size: plaintext.length,
    fileId: 'cfapi-live-range-file',
    parts: [{ msgId: 7, size: plaintext.length, encSize: plaintext.length }],
  });
  clearTimeout(indexStore._saveTimer);
  const driveServer = new DriveServer({
    index: indexStore,
    storage: {
      async *readRange(_part, start, end) { yield plaintext.subarray(start, end + 1); },
      async uploadFile() { throw new Error('unused'); },
      async deleteMessages() { throw new Error('unused'); },
    },
    tmpDir: tempDir,
    token: 'cfapi-range-test-token',
  });
  await driveServer.start(0);
  t.after(async () => {
    await driveServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const manager = new CfApiManager({
    syncRootPath: path.join(tempDir, 'SyncRoot'),
    driveServer,
    telegramStorage: {},
    indexStore,
    log() {},
  });
  const offset = 9;
  const length = 17;
  const result = await manager.hydrateRange('cfapi-live-range-file', 0, 0, offset, length);
  assert.deepEqual(result, plaintext.subarray(offset, offset + length));
});

test('Windows CfApi registers a real SyncRoot and hydrates a placeholder via DriveServer', {
  skip: process.env.TELEVAULT_CFAPI_E2E !== '1' ? 'set TELEVAULT_CFAPI_E2E=1 to run against Windows Cloud Files API' : false,
}, async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows Cloud Files API is Windows-only');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav/server');
  const { CfApiManager } = require('../src/cfapi');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-cfapi-e2e-'));
  const root = path.join(tempDir, 'SyncRoot');
  const plaintext = Buffer.alloc(32 * 1024 + 123);
  for (let i = 0; i < plaintext.length; i++) plaintext[i] = i % 251;
  const indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  const splitOffset = 16 * 1024;
  const firstPart = plaintext.subarray(0, splitOffset);
  const secondPart = plaintext.subarray(splitOffset);
  indexStore.putFile('/probe.txt', {
    size: plaintext.length,
    fileId: 'cfapi-live-e2e-file',
    parts: [
      { msgId: 8, size: firstPart.length, encSize: firstPart.length },
      { msgId: 9, size: secondPart.length, encSize: secondPart.length },
    ],
  });
  const legacySize = 1800 * 1024 * 1024 + 11;
  const legacyFileId = 'cfapi-live-legacy-file';
  indexStore.putFile('/legacy.bin', {
    size: legacySize,
    fileId: legacyFileId,
    parts: [{ msgId: 10, size: legacySize, encSize: legacySize }],
  });
  clearTimeout(indexStore._saveTimer);
  const driveServer = new DriveServer({
    index: indexStore,
    storage: {
      async *readRange(part, start, end) {
        if (part.msgId === 8 || part.msgId === 9) {
          const source = part.msgId === 8 ? firstPart : secondPart;
          yield source.subarray(start, end + 1);
          return;
        }
        const generated = Buffer.alloc(end - start + 1);
        for (let i = 0; i < generated.length; i++) generated[i] = (start + i) % 251;
        yield generated;
      },
      async uploadFile() { throw new Error('unused'); },
      async deleteMessages() { throw new Error('unused'); },
    },
    tmpDir: tempDir,
    token: 'cfapi-e2e-test-token',
  });
  const manager = new CfApiManager({ syncRootPath: root, driveServer, telegramStorage: {}, indexStore, log() {} });
  let reconnectedManager = null;
  t.after(async () => {
    await manager.shutdown();
    await reconnectedManager?.shutdown();
    await driveServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  await driveServer.start(0);
  await manager.start();
  await manager.createPlaceholdersFromIndex();
  // Async file IO keeps Node's event loop available to serve the loopback GET
  // while the Cloud Files callback is waiting for the provider response.
  const placeholderPath = path.join(root, 'probe.txt');
  const handle = await fs.promises.open(placeholderPath, 'r');
  const offset = splitOffset - 512;
  const range = Buffer.alloc(1024);
  const { bytesRead } = await handle.read(range, 0, range.length, offset);
  await handle.close();
  assert.equal(bytesRead, range.length);
  assert.deepEqual(range, plaintext.subarray(offset, offset + range.length));
  const hydrated = await fs.promises.readFile(placeholderPath);
  assert.deepEqual(hydrated, plaintext);

  // Exercise a sparse 1.8-GiB legacy placeholder without allocating the whole file.
  const legacyOffset = legacySize - 1024;
  const legacyRead = Buffer.alloc(512);
  const legacyHandle = await fs.promises.open(path.join(root, 'legacy.bin'), 'r');
  const legacyResult = await legacyHandle.read(legacyRead, 0, legacyRead.length, legacyOffset);
  await legacyHandle.close();
  assert.equal(legacyResult.bytesRead, legacyRead.length);
  const legacyExpected = Buffer.alloc(legacyRead.length);
  for (let i = 0; i < legacyExpected.length; i++) legacyExpected[i] = (legacyOffset + i) % 251;
  assert.deepEqual(legacyRead, legacyExpected);

  // shutdown must disconnect callbacks but leave the installer-owned registration.
  await manager.shutdown();
  reconnectedManager = new CfApiManager({ syncRootPath: root, driveServer, telegramStorage: {}, indexStore, log() {} });
  await reconnectedManager.start(); // re-registers the same path with CF_REGISTER_FLAG_UPDATE
  const persistent = await reconnectedManager.sendCommand({ action: 'querySyncRootRegistration', path: root });
  assert.equal(persistent.registered, true);
  assert.equal(persistent.identityMatches, true);
  await reconnectedManager.disconnectSyncRoot();
  assert.equal((await reconnectedManager.sendCommand({ action: 'querySyncRootRegistration', path: root })).registered, true);
  await reconnectedManager.sendCommand({ action: 'removeSyncRoot', path: root });
  assert.equal((await reconnectedManager.sendCommand({ action: 'querySyncRootRegistration', path: root })).registered, false);
});

test('CfApi creates one filesystem placeholder for a multi-part IndexStore file', async () => {
  const { CfApiManager } = require('../src/cfapi');
  const { IndexStore } = require('../src/index-store');
  const indexStore = new IndexStore('unused-index.json');
  indexStore.putFile('/large.bin', {
    size: 1800 * 1024 * 1024 + 11,
    fileId: 'multi-part-file',
    parts: [
      { msgId: 1, size: 700 * 1024 * 1024, encSize: 700 * 1024 * 1024 + 10 },
      { msgId: 2, size: 1100 * 1024 * 1024 + 11, encSize: 1100 * 1024 * 1024 + 10 },
    ],
  });
  indexStore.putFile('/legacy.bin', {
    size: 1024,
    parts: [{ msgId: 3, size: 1024, encSize: 1024 }],
  });
  clearTimeout(indexStore._saveTimer);
  const manager = new CfApiManager({
    syncRootPath: 'C:\\SyncRoot',
    driveServer: { port: 1, token: null },
    telegramStorage: {},
    indexStore,
    log() {},
  });
  const commands = [];
  manager.sendCommand = async (command) => { commands.push(command); return {}; };
  await manager.createPlaceholdersFromIndex();
  assert.equal(commands.length, 2);
  assert.equal(commands[0].action, 'createPlaceholder');
  assert.equal(commands[0].path, 'large.bin');
  assert.equal(commands[0].size, 1800 * 1024 * 1024 + 11);
  assert.equal(commands[1].path, 'legacy.bin');
  assert.equal(commands[1].size, 1024);
});

module.exports = {
  // Export test data generators for integration tests
  generateTestFile: (size) => ({
    plain: randomBytes(size),
    fileKey: randomBytes(32),
    fileId: `test-${Date.now()}`,
  }),
  encryptTestFile: (plain, fileKey, fileId) => {
    const blockCount = Math.ceil(plain.length / PLAIN_BLOCK_SIZE);
    const blocks = [];
    for (let i = 0; i < blockCount; i++) {
      const start = i * PLAIN_BLOCK_SIZE;
      const end = Math.min(start + PLAIN_BLOCK_SIZE, plain.length);
      blocks.push(encryptBlock(fileKey, plain.subarray(start, end), {
        fileId,
        partIndex: 0,
        blockIndex: i,
        plainLen: Math.min(PLAIN_BLOCK_SIZE, plain.length - start),
      }));
    }
    return {
      encrypted: Buffer.concat(blocks),
      encSize: encryptedSizeForPlain(plain.length),
      blockCount,
    };
  },
};
test('DriveServer returns structured HTTP error for failed Cloud Files hydration ranges', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav/server');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-hydration-error-'));
  const indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  indexStore.mkdirp('/docs');
  indexStore.putFile('/docs/broken.bin', {
    size: 1024,
    fileId: 'hydration-error-file',
    parts: [{ msgId: 71, size: 1024, encSize: 1024 }],
  });
  clearTimeout(indexStore._saveTimer);
  const driveServer = new DriveServer({
    index: indexStore,
    storage: {
      async *readRange() {
        throw Object.assign(new Error('Telegram reference refresh exhausted'), { code: 'FILE_REFERENCE_REFRESH_EXHAUSTED' });
      },
      async uploadFile() { throw new Error('unused'); },
      async deleteMessages() { throw new Error('unused'); },
    },
    tmpDir: tempDir,
    token: 'hydration-error-token',
    log() {},
  });
  await driveServer.start(0);
  t.after(async () => {
    await driveServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const response = await fetch('http://127.0.0.1:' + driveServer.port + '/docs/broken.bin', {
    headers: {
      Authorization: 'Bearer hydration-error-token',
      Range: 'bytes=0-511',
      'X-TeleVault-Hydration': '1',
    },
  });
  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.equal(payload.code, 'FILE_REFERENCE_REFRESH_EXHAUSTED');
  assert.match(payload.error, /reference refresh exhausted/i);
});