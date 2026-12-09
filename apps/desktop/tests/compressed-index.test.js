'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const {
  COMPRESSED_INDEX_MAGIC,
  COMPRESSED_INDEX_VERSION,
  isCompressedIndexPayload,
  compressIndexPayload,
  decompressIndexPayload,
  decompressIndexPayloadAsync,
  MAX_DECOMPRESSED_INDEX_BYTES,
  IndexDecompressTooLargeError,
} = require('../src/compressed-index');
const {
  encryptIndexPayload,
  decryptIndexPayload,
} = require('../src/crypto');

const MASTER_KEY = Buffer.alloc(32, 7);
const INDEX_HKDF_INFO = Buffer.from('televault:index:v1', 'utf8');
const OUTER_MAGIC = Buffer.from('TVLT1', 'ascii');

function bigIndexJson() {
  const nodes = [{ path: '/', type: 'dir', mtime: 1700000000000, ctime: 1700000000000 }];
  for (let i = 0; i < 400; i++) {
    nodes.push({
      path: `/Pasta/Subpasta/arquivo-de-teste-${i}.bin`,
      type: 'file',
      size: 1048576 + i,
      mtime: 1700000000000 + i,
      ctime: 1700000000000 + i,
      parts: [{ msgId: 100000 + i, chat: { type: 'channel', id: '-1001234567890' }, size: 1048576, dono: true }],
    });
  }
  return { app: 'televault', version: 1, rev: 42, nodes, meta: { vault: null, pastas: {}, sync: { chats: {}, ultimo: 1700000000000 } } };
}

// Builds a legacy TVLT1 seal whose inner plaintext is raw JSON (no zstd), exactly
// the way the previous implementation produced it.
function sealLegacyRawJson(masterKey, plain) {
  const salt = nodeCrypto.randomBytes(32);
  const iv = nodeCrypto.randomBytes(12);
  const aad = Buffer.concat([OUTER_MAGIC, salt]);
  const indexKey = Buffer.from(nodeCrypto.hkdfSync('sha256', masterKey, salt, INDEX_HKDF_INFO, 32));
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', indexKey, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([OUTER_MAGIC, salt, iv, ct, cipher.getAuthTag()]);
}

test('compressIndexPayload prefixes TVLZ1 + version and decompressIndexPayload round-trips', () => {
  const raw = Buffer.from(JSON.stringify(bigIndexJson()), 'utf8');
  const compressed = compressIndexPayload(raw);

  assert.ok(isCompressedIndexPayload(compressed), 'big payload must be compressed');
  assert.equal(compressed.subarray(0, 5).toString('ascii'), 'TVLZ1');
  assert.equal(compressed[5], COMPRESSED_INDEX_VERSION);
  assert.ok(compressed.length < raw.length, 'compressed must be smaller than raw');
  assert.deepEqual(decompressIndexPayload(compressed), raw);
});

test('compressIndexPayload returns the raw buffer unchanged when compression does not shrink it', () => {
  const raw = Buffer.from('hi', 'utf8');
  const out = compressIndexPayload(raw);

  assert.equal(isCompressedIndexPayload(out), false);
  assert.deepEqual(out, raw);
  assert.deepEqual(decompressIndexPayload(out), raw);
});

test('decompressIndexPayload passes through legacy raw JSON buffers', () => {
  const raw = Buffer.from('{"legacy":true,"nodes":[]}', 'utf8');

  assert.equal(isCompressedIndexPayload(raw), false);
  assert.deepEqual(decompressIndexPayload(raw), raw);
});

test('isCompressedIndexPayload is false for the outer TVLT1 container', () => {
  const sealed = encryptIndexPayload(MASTER_KEY, bigIndexJson());

  assert.ok(sealed.subarray(0, 5).equals(OUTER_MAGIC));
  assert.equal(isCompressedIndexPayload(sealed), false);
  assert.equal(isCompressedIndexPayload('TVLZ1'), false);
});

test('encryptIndexPayload/decryptIndexPayload round-trip a large index through zstd', () => {
  const index = bigIndexJson();
  const sealed = encryptIndexPayload(MASTER_KEY, index);

  assert.deepEqual(decryptIndexPayload(MASTER_KEY, sealed), index);
});

test('decryptIndexPayload still opens legacy TVLT1 files whose plaintext is raw JSON', () => {
  const index = bigIndexJson();
  const raw = Buffer.from(JSON.stringify(index), 'utf8');
  const legacy = sealLegacyRawJson(MASTER_KEY, raw);

  assert.equal(isCompressedIndexPayload(legacy), false);
  assert.deepEqual(decryptIndexPayload(MASTER_KEY, legacy), index);
});

test('representative index JSON compresses well below the raw size', () => {
  const raw = Buffer.from(JSON.stringify(bigIndexJson()), 'utf8');
  const compressed = compressIndexPayload(raw);
  const ratio = raw.length / compressed.length;

  assert.ok(ratio > 3, `expected ratio > 3x, got ${ratio.toFixed(2)}x`);
});


test('payload descompactado acima do teto falha tipado sem descompactar', () => {
  const oversized = Buffer.alloc(MAX_DECOMPRESSED_INDEX_BYTES + 1, 0x61);
  const wrapped = compressIndexPayload(oversized);
  assert.ok(isCompressedIndexPayload(wrapped));
  assert.throws(
    () => decompressIndexPayload(wrapped),
    (error) => error instanceof IndexDecompressTooLargeError
      && error.code === 'ERR_INDEX_DECOMPRESS_TOO_LARGE'
      && error.declaredSize === MAX_DECOMPRESSED_INDEX_BYTES + 1,
  );
});

test('payload exatamente no teto descompacta normalmente', () => {
  const exact = Buffer.alloc(MAX_DECOMPRESSED_INDEX_BYTES, 0x62);
  const wrapped = compressIndexPayload(exact);
  assert.deepEqual(decompressIndexPayload(wrapped), exact);
});

test('decompress assíncrono acima do teto rejeita com o mesmo erro tipado', async () => {
  const oversized = Buffer.alloc(MAX_DECOMPRESSED_INDEX_BYTES + 1, 0x63);
  const wrapped = compressIndexPayload(oversized);
  await assert.rejects(
    decompressIndexPayloadAsync(wrapped),
    (error) => error instanceof IndexDecompressTooLargeError && error.code === 'ERR_INDEX_DECOMPRESS_TOO_LARGE',
  );
});

test('índice TVLT1 com payload descompactado acima do teto é rejeitado na abertura', () => {
  const sealed = encryptIndexPayload(MASTER_KEY, { nodes: [], blob: 'a'.repeat(MAX_DECOMPRESSED_INDEX_BYTES + 1) });
  assert.throws(() => decryptIndexPayload(MASTER_KEY, sealed), IndexDecompressTooLargeError);
});
