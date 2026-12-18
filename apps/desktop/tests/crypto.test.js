'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { randomBytes } = require('node:crypto');
const {
  ENC_BLOCK_SIZE, PLAIN_BLOCK_SIZE, OVERHEAD,
  generateSalt, deriveMasterKey, createKeyCheck, verifyMasterKey,
  wrapFileKey, unwrapFileKey, encryptBlock, decryptBlock,
  ChunkEncryptor, createBlockEncryptStream, encryptedSizeForPlain, mapPlainRange,
  isEncryptedIndexPayload, encryptIndexPayload, decryptIndexPayload,
  assertScryptParams, sanitizeVaultMeta,
  exportVaultKeyPayload, importVaultKeyPayload, DEFAULT_SCRYPT_PARAMS,
} = require('../src/crypto');

const masterKey = Buffer.alloc(32, 1);
const otherKey = Buffer.alloc(32, 2);
const fileKey = Buffer.alloc(32, 3);
const meta = { fileId: 'file-id', partIndex: 4, blockIndex: 7 };
const authError = /authenticate/i;

function flipByte(buffer, offset) {
  const changed = Buffer.from(buffer);
  changed[offset] ^= 1;
  return changed;
}

test('scrypt é determinístico e depende da senha e do salt', async () => {
  const salt = generateSalt();
  const otherSalt = generateSalt();
  assert.equal(salt.length, 32);
  assert.notDeepEqual(salt, otherSalt);
  assert.equal(generateSalt(16).length, 16);
  assert.throws(() => generateSalt(15), RangeError);

  const key = await deriveMasterKey('senha de teste', salt);
  assert.equal(key.length, 32);
  assert.deepEqual(await deriveMasterKey('senha de teste', salt), key);
  assert.notDeepEqual(await deriveMasterKey('outra senha', salt), key);
  assert.notDeepEqual(await deriveMasterKey('senha de teste', otherSalt), key);
  await assert.rejects(deriveMasterKey('', salt), /vazia/);
});

test('keyCheck aceita somente a chave correta e um envelope válido', () => {
  const check = createKeyCheck(masterKey);
  assert.equal(verifyMasterKey(masterKey, JSON.parse(JSON.stringify(check))), true);
  assert.equal(verifyMasterKey(otherKey, check), false);
  assert.equal(verifyMasterKey(masterKey, null), false);
  assert.equal(verifyMasterKey(masterKey, { ...check, v: 2 }), false);
  const tag = flipByte(Buffer.from(check.tag, 'base64'), 0).toString('base64');
  assert.equal(verifyMasterKey(masterKey, { ...check, tag }), false);
});

test('envelope da chave de arquivo autentica a chave mestra e o fileId', () => {
  const wrapped = JSON.parse(JSON.stringify(wrapFileKey(masterKey, fileKey, meta.fileId)));
  assert.deepEqual(unwrapFileKey(masterKey, wrapped, meta.fileId), fileKey);
  assert.throws(() => unwrapFileKey(otherKey, wrapped, meta.fileId), authError);
  assert.throws(() => unwrapFileKey(masterKey, wrapped, 'other-id'), authError);
});

for (const size of [1, 32771, 1048548]) {
  test(`bloco de ${size} bytes preserva o conteúdo e o alinhamento`, () => {
    assert.equal(PLAIN_BLOCK_SIZE, 1048548);
    const plain = randomBytes(size);
    const encrypted = encryptBlock(fileKey, plain, meta);
    assert.equal(encrypted.length, size + 28);
    if (size === PLAIN_BLOCK_SIZE) assert.equal(encrypted.length, 1048576);
    assert.deepEqual(decryptBlock(fileKey, encrypted, meta), plain);
  });
}

test('GCM rejeita alterações no IV, ciphertext, tag e campos do AAD', () => {
  const encrypted = encryptBlock(fileKey, Buffer.from('conteúdo autenticado'), meta);
  for (const offset of [0, 12, encrypted.length - 1]) {
    assert.throws(() => decryptBlock(fileKey, flipByte(encrypted, offset), meta), authError);
  }
  for (const [field, value] of Object.entries({ fileId: 'wrong', partIndex: 5, blockIndex: 8 })) {
    assert.throws(() => decryptBlock(fileKey, encrypted, { ...meta, [field]: value }), authError, field);
  }
});

for (const size of [0, 2 * PLAIN_BLOCK_SIZE, 3 * PLAIN_BLOCK_SIZE + 37]) {
  test(`cifragem incremental e via stream de ${size} bytes`, async () => {
    const plain = randomBytes(size);
    const chunks = size === 0 ? [] : [
      plain.subarray(0, 17),
      plain.subarray(17, PLAIN_BLOCK_SIZE - 1),
      plain.subarray(PLAIN_BLOCK_SIZE - 1, 2 * PLAIN_BLOCK_SIZE + 9),
      plain.subarray(2 * PLAIN_BLOCK_SIZE + 9),
    ];
    const expectedBlocks = Math.ceil(size / PLAIN_BLOCK_SIZE);
    function verifyOutput(encrypted, stats) {
      assert.equal(stats.plainSize, size);
      assert.equal(stats.blockCount, expectedBlocks);
      assert.equal(stats.encSize, encryptedSizeForPlain(size));
      assert.equal(stats.encSize, size + 28 * expectedBlocks);
      assert.equal(encrypted.length, stats.encSize);
      const blocks = [];
      for (let offset = 0; offset < encrypted.length; offset += ENC_BLOCK_SIZE) {
        blocks.push(decryptBlock(fileKey, encrypted.subarray(offset, offset + ENC_BLOCK_SIZE), {
          ...meta, blockIndex: offset / ENC_BLOCK_SIZE,
        }));
      }
      assert.deepEqual(Buffer.concat(blocks), plain);
    }

    const encryptor = new ChunkEncryptor({ fileKey, ...meta });
    const encrypted = chunks.flatMap((chunk) => encryptor.push(chunk));
    assert.equal(encrypted.length, Math.floor(size / PLAIN_BLOCK_SIZE));
    encrypted.push(...encryptor.flush());
    verifyOutput(Buffer.concat(encrypted), encryptor.stats());
    assert.deepEqual(encryptor.flush(), []);

    const stream = createBlockEncryptStream({ fileKey, ...meta });
    const output = [];
    await pipeline(Readable.from(chunks), stream, async (source) => {
      for await (const chunk of source) output.push(chunk);
    });
    verifyOutput(Buffer.concat(output), stream);
  });
}

test('mapPlainRange mapeia offsets, fim inclusivo e último bloco parcial', () => {
  const block = PLAIN_BLOCK_SIZE;
  assert.deepEqual(mapPlainRange(block - 3, block + 99, block + 7), {
    firstBlock: 0,
    lastBlock: 1,
    blocks: [
      { blockIndex: 0, encOffset: 0, encLength: ENC_BLOCK_SIZE, sliceStart: block - 3, sliceEnd: block },
      { blockIndex: 1, encOffset: ENC_BLOCK_SIZE, encLength: OVERHEAD + 7, sliceStart: 0, sliceEnd: 7 },
    ],
  });
  assert.deepEqual(mapPlainRange(block, block, 2 * block).blocks, [
    { blockIndex: 1, encOffset: ENC_BLOCK_SIZE, encLength: ENC_BLOCK_SIZE, sliceStart: 0, sliceEnd: 1 },
  ]);
  const empty = { firstBlock: 0, lastBlock: -1, blocks: [] };
  assert.deepEqual(mapPlainRange(0, 0, 0), empty);
  assert.deepEqual(mapPlainRange(block, block + 1, block), empty);
  assert.deepEqual(mapPlainRange(5, 4), empty);
  assert.throws(() => mapPlainRange(-1, 0, 1), RangeError);
});

test('cifragem de índice zera a chave derivada e o buffer temporário de plaintext', () => {
  const { IndexPayloadCipher } = require('../src/crypto/index-cipher');
  const indexKey = Buffer.alloc(32, 0x6a);
  const plain = Buffer.from('conteúdo privado do índice', 'utf8');
  const salt = Buffer.alloc(32, 0x31);
  const iv = Buffer.alloc(12, 0x72);
  const aad = Buffer.concat([Buffer.from('TVLT1', 'ascii'), salt]);
  const encrypted = IndexPayloadCipher._sealIndex(indexKey, salt, iv, aad, plain);
  assert.equal(encrypted.length, plain.length + 16 + 5 + 32 + 12);
  assert.deepEqual(indexKey, Buffer.alloc(32));
  assert.deepEqual(plain, Buffer.alloc(plain.length));
});

test('índice TVLT1 é identificado e autenticado antes de decodificar JSON', () => {
  const json = { rev: 3, nodes: [{ path: '/Relatório privado.txt' }], meta: { vault: { v: 1 } } };
  const encrypted = encryptIndexPayload(masterKey, json);
  assert.equal(isEncryptedIndexPayload(encrypted), true);
  assert.equal(isEncryptedIndexPayload(new Uint8Array(encrypted)), true);
  assert.equal(isEncryptedIndexPayload(Buffer.from(JSON.stringify(json))), false);
  assert.equal(isEncryptedIndexPayload(Buffer.from('TVLT1')), false);
  assert.equal(isEncryptedIndexPayload(null), false);
  assert.equal(isEncryptedIndexPayload(flipByte(encrypted, 0)), false);
  assert.equal(encrypted.includes(Buffer.from(json.nodes[0].path)), false);
  assert.deepEqual(decryptIndexPayload(masterKey, encrypted), json);
  assert.throws(() => decryptIndexPayload(otherKey, encrypted), authError);
  assert.throws(() => decryptIndexPayload(masterKey, flipByte(encrypted, encrypted.length - 1)), authError);
  assert.throws(() => decryptIndexPayload(masterKey, flipByte(encrypted, 5)), authError);
  assert.throws(() => decryptIndexPayload(masterKey, flipByte(encrypted, 0)), /Cabeçalho/);
  assert.throws(() => decryptIndexPayload(masterKey, encrypted.subarray(0, 64)), /truncado/);
});

function vaultMetadata() {
  return {
    v: 1,
    salt: generateSalt().toString('base64'),
    scryptParams: { ...DEFAULT_SCRYPT_PARAMS },
    keyCheck: createKeyCheck(masterKey),
    updatedAt: 123,
  };
}

test('TVKEY1 protegido exige a senha de exportação correta', async () => {
  const vault = vaultMetadata();
  const password = 'senha de transporte';
  const raw = await exportVaultKeyPayload(masterKey, vault, password);
  const payload = JSON.parse(raw);
  assert.equal(payload.format, 'TVKEY1');
  assert.equal(payload.encrypted, true);
  assert.equal(Object.hasOwn(payload, 'masterKey'), false);
  await assert.rejects(importVaultKeyPayload(raw), { code: 'EXPORT_PASSWORD_REQUIRED' });
  await assert.rejects(importVaultKeyPayload(raw, 'senha incorreta'), /Senha de importação incorreta/);
  assert.deepEqual(await importVaultKeyPayload(raw, password), { masterKey, vault, encrypted: true });
});

test('TVKEY1 direto restaura a chave e rejeita verificador incompatível', async () => {
  const vault = vaultMetadata();
  const raw = await exportVaultKeyPayload(masterKey, vault);
  const payload = JSON.parse(raw);
  assert.equal(payload.format, 'TVKEY1');
  assert.equal(payload.encrypted, false);
  assert.equal(payload.masterKey, masterKey.toString('base64'));
  assert.deepEqual(await importVaultKeyPayload(Buffer.from(raw)), { masterKey, vault, encrypted: false });

  payload.vault.keyCheck = createKeyCheck(otherKey);
  await assert.rejects(importVaultKeyPayload(JSON.stringify(payload)), /não corresponde ao verificador/);
});

test('exportVaultKeyPayload com senha gera JSON externo sem o campo vault, e sanitizeVaultMeta remove campos extras ao importar', async () => {
  const dirtyVault = {
    ...vaultMetadata(),
    extraOuter: 'remover',
    scryptParams: { ...DEFAULT_SCRYPT_PARAMS, extraSp: 99 },
    keyCheck: { ...createKeyCheck(masterKey), extraKc: 'remover' },
  };
  const raw = await exportVaultKeyPayload(masterKey, dirtyVault, 'senha-exportacao');
  const outer = JSON.parse(raw);
  assert.equal(outer.format, 'TVKEY1');
  assert.equal(outer.encrypted, true);
  assert.equal(Object.hasOwn(outer, 'vault'), false);
  assert.equal(Object.hasOwn(outer, 'masterKey'), false);

  const sanitized = sanitizeVaultMeta(dirtyVault);
  assert.equal(Object.hasOwn(sanitized, 'extraOuter'), false);
  assert.equal(Object.hasOwn(sanitized.scryptParams, 'extraSp'), false);
  assert.equal(Object.hasOwn(sanitized.keyCheck, 'extraKc'), false);
  assert.deepEqual(Object.keys(sanitized).sort(), ['keyCheck', 'salt', 'scryptParams', 'updatedAt', 'v']);

  const plainRaw = await exportVaultKeyPayload(masterKey, vaultMetadata());
  const plainPayload = JSON.parse(plainRaw);
  plainPayload.vault = dirtyVault;
  const imported = await importVaultKeyPayload(JSON.stringify(plainPayload));
  assert.deepEqual(imported.vault, sanitized);
});

test('assertScryptParams rejeita parâmetros fora do intervalo ou inválidos, e importVaultKeyPayload rejeita payload > 1048576 bytes', async () => {
  assert.deepEqual(assertScryptParams({ N: 1024, r: 1, p: 1 }), { N: 1024, r: 1, p: 1 });
  assert.deepEqual(assertScryptParams({ N: 65536, r: 8, p: 4 }), { N: 65536, r: 8, p: 4 });

  for (const N of [512, 262144, 1025, 3000, 0, -1024]) {
    assert.throws(() => assertScryptParams({ N, r: 8, p: 1 }), RangeError);
  }
  for (const r of [0, 17, -1, 1.5]) {
    assert.throws(() => assertScryptParams({ N: 1024, r, p: 1 }), RangeError);
  }
  for (const p of [0, 5, -1, 2.5]) {
    assert.throws(() => assertScryptParams({ N: 1024, r: 8, p }), RangeError);
  }

  const oversizedStr = ' '.repeat(1048577);
  const oversizedBuf = Buffer.alloc(1048577, 0x20);
  await assert.rejects(importVaultKeyPayload(oversizedStr), /1 MiB/);
  await assert.rejects(importVaultKeyPayload(oversizedBuf), /1 MiB/);
});

test('parâmetros scrypt acima do teto são rejeitados antes de derivar chave ou provar senha', async () => {
  assert.throws(() => assertScryptParams({ N: 131072, r: 8, p: 1 }), RangeError);
  assert.throws(() => assertScryptParams({ N: 65536, r: 16, p: 1 }), RangeError);
  await assert.rejects(deriveMasterKey('senha', Buffer.alloc(32, 1), { N: 131072, r: 8, p: 1 }), RangeError);

  const protectedPayload = JSON.parse(await exportVaultKeyPayload(masterKey, vaultMetadata(), 'export-senha'));
  protectedPayload.kdf.scryptParams = { N: 131072, r: 8, p: 1 };
  await assert.rejects(importVaultKeyPayload(JSON.stringify(protectedPayload), 'export-senha'), /scrypt/);
});

