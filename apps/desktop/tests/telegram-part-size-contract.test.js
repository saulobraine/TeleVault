'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('telegram');
const { RequestState } = require('telegram/network/RequestState');
const { MessageContainer, TLMessage } = require('telegram/tl/core');
const {
  VALID_PART_SIZES_KIB,
  TELEGRAM_MAX_PARTS,
  MAX_LOGICAL_PART_MIB,
  clampLogicalPartMib,
  normalizePartSizeKib,
} = require('../src/tuning');
const { encryptedSizeForPlain } = require('../src/crypto');
const { planTelegramSubParts } = require('../src/cli/upload-core');

const KIB = 1024;
const MIB = 1024 * KIB;
const TELEGRAM_MAX_PART_BYTES = 512 * KIB;

test('partes MTProto respeitam o limite de 512 KiB e cabem no MessagePacker do GramJS', () => {
  assert.deepEqual([...VALID_PART_SIZES_KIB], [64, 128, 256, 512]);
  assert.equal(normalizePartSizeKib(1024), 512, 'config legado de 1 MiB deve ser normalizado');
  assert.equal(normalizePartSizeKib(2048), 512, 'config legado de 2 MiB deve ser normalizado');

  for (const partSizeKib of VALID_PART_SIZES_KIB) {
    const request = new Api.upload.SaveBigFilePart({
      fileId: 1n,
      filePart: 0,
      fileTotalParts: 1,
      bytes: Buffer.alloc(partSizeKib * KIB),
    });
    const state = new RequestState(request);
    assert.ok(
      state.data.length + TLMessage.SIZE_OVERHEAD <= MessageContainer.MAXIMUM_SIZE,
      `${partSizeKib} KiB excede o payload permitido pelo MessagePacker`,
    );
  }

  const oversized = new RequestState(new Api.upload.SaveBigFilePart({
    fileId: 1n,
    filePart: 0,
    fileTotalParts: 1,
    bytes: Buffer.alloc(1024 * KIB),
  }));
  assert.ok(
    oversized.data.length + TLMessage.SIZE_OVERHEAD > MessageContainer.MAXIMUM_SIZE,
    '1 MiB reproduz Request Payload is too big no GramJS',
  );
});

test('parte lógica máxima deixa margem para overhead AES-GCM dentro das 4000 partes MTProto', () => {
  assert.equal(MAX_LOGICAL_PART_MIB, 1999);
  assert.equal(clampLogicalPartMib(2048), 1999);
  assert.equal(clampLogicalPartMib(99999), 1999);

  const encryptedSize = encryptedSizeForPlain(MAX_LOGICAL_PART_MIB * MIB);
  const plan = planTelegramSubParts({
    sizeBytes: encryptedSize,
    requestedPartSizeKib: 2048,
  });

  assert.equal(plan.partSizeBytes, TELEGRAM_MAX_PART_BYTES);
  assert.ok(plan.partCount <= TELEGRAM_MAX_PARTS);
  assert.ok(plan.partCount > 0);
});

test('CLI rejeita uma parte lógica cifrada acima do teto real de 4000 partes', () => {
  const encryptedSize = encryptedSizeForPlain(2000 * MIB);
  assert.throws(
    () => planTelegramSubParts({ sizeBytes: encryptedSize, requestedPartSizeKib: 512 }),
    /4000/,
  );
});
