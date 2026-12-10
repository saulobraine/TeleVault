'use strict';

// D1 (Cipher P2): legacyThreshold em cfapi/protocol.ts deriva de PART_PLAIN_MAX
// (1800 * PLAIN_BLOCK_SIZE = 1.887.386.400 B), nao de 1800 MiB hardcoded
// (1.887.436.800 B). Fronteira: plain==PART_PLAIN_MAX fica no ramo legado
// (chunk integral, isPartial=false); plain==PART_PLAIN_MAX+1 entra no ramo
// chunked (bodyChunk>0, isPartial=true).
// TEMP+fakes only; nenhum disco de perfil tocado.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PART_PLAIN_MAX } = require('../src/webdav/constants');
const { buildPlaceholdersFromIndex } = require('../src/cfapi/protocol');

function fileNode(size) {
  return {
    path: '/big.bin',
    type: 'file',
    size,
    mtime: 1000,
    ctime: 1000,
    fileId: 'file-big',
    parts: [{ msgId: 9, size }],
  };
}

function placeholderFor(size) {
  const fakeIndex = { list: () => [fileNode(size)] };
  const placeholders = buildPlaceholdersFromIndex(fakeIndex);
  return placeholders.find((ph) => ph.path === 'big.bin');
}

test('D1 fronteira: plain == PART_PLAIN_MAX usa ramo legado integral', () => {
  assert.equal(PART_PLAIN_MAX, 1887386400);
  const ph = placeholderFor(PART_PLAIN_MAX);
  assert.ok(ph, 'placeholder esperado');
  assert.equal(ph.isPartial, false);
  assert.equal(ph.chunkSize, PART_PLAIN_MAX);
});

test('D1 fronteira: plain == PART_PLAIN_MAX + 1 usa ramo chunked parcial', () => {
  const ph = placeholderFor(PART_PLAIN_MAX + 1);
  assert.ok(ph, 'placeholder esperado');
  assert.equal(ph.isPartial, true);
  assert.equal(ph.chunkSize, 100 * 1024 * 1024);
});

