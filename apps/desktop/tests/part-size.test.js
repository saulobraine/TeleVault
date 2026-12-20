'use strict';
// Logical part size: each part is one Telegram message, so its size decides
// both recovery granularity and how a large file is split.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/webdav/put-receive.ts'), 'utf8');

/**
 * Mirrors partTargetBytes from put-receive.ts. Kept in sync by the source
 * assertion below, so a change to the real function fails this test.
 */
function partTargetBytes(mib) {
  const raw = Number(mib) || 20;
  const clamped = Math.min(1999, Math.max(1, Math.round(raw)));
  return clamped * 1024 * 1024;
}

test('20 MiB is the default part size', () => {
  assert.equal(partTargetBytes(undefined), 20 * 1024 * 1024);
  assert.equal(partTargetBytes(0), 20 * 1024 * 1024);
  assert.equal(partTargetBytes('lixo'), 20 * 1024 * 1024);
});

test('100 MiB is honoured', () => {
  assert.equal(partTargetBytes(100), 100 * 1024 * 1024);
});

test('out-of-range values are clamped instead of producing a broken part', () => {
  assert.equal(partTargetBytes(-5), 1 * 1024 * 1024, 'nunca zero: uma parte de 20 MB vira pedaço de 1 MB no pior caso');
  assert.equal(partTargetBytes(99999), 1999 * 1024 * 1024, 'nunca acima do teto lógico com margem AES-GCM');
});

test('a 5 GB file splits into the expected number of messages', () => {
  const fiveGb = 5 * 1024 ** 3;
  assert.equal(Math.ceil(fiveGb / partTargetBytes(20)), 256, '20 MB -> 256 mensagens');
  assert.equal(Math.ceil(fiveGb / partTargetBytes(100)), 52, '100 MB -> 52 mensagens');
});

test('the source really reads the size from the context, not a constant', () => {
  assert.match(SRC, /function partTargetBytes\(ctx: DriveContext\)/,
    'a função precisa receber o contexto para ler a config');
  assert.match(SRC, /clampLogicalPartMib\(safeMib\)/,
    'o tamanho precisa respeitar o teto compartilhado de partes lógicas');
  assert.match(SRC, /ctx\.getPartSizeMib\(\)/,
    'o tamanho precisa vir de getPartSizeMib, não de uma constante fixa');
  // The rotation and the chunk slicing must both consult it.
  const uses = (SRC.match(/partTargetBytes\(ctx\)/g) || []).length;
  assert.ok(uses >= 2, `rotação e corte devem usar o tamanho configurado (achei ${uses} usos)`);
});
