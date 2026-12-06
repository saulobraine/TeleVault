'use strict';
// Regression: a drive letter left behind by an abandoned rclone service must be
// recognised as stale (safe to release) and never confused with a real volume.
//
// The only reliable signal in `mountvol <letter>: /L` output is a volume GUID.
// For a free letter Windows prints an arbitrary error sentence, so "is the
// output empty?" is the wrong question — an error message is not empty.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { isMountvolTargetEmpty } = require(path.join(ROOT, 'src/mount/orphan-letter.js'));

const BS = String.fromCharCode(92);

test('a volume GUID means the letter is genuinely bound to a filesystem', () => {
  const real = `    ${BS}${BS}?${BS}Volume{35288651-0406-4ed2-be4e-55077e80856f}${BS}`;
  assert.equal(isMountvolTargetEmpty(real), false);
});

test('the Windows error sentence means no volume backs the letter', () => {
  assert.equal(isMountvolTargetEmpty('O sistema não pode encontrar o arquivo especificado.'), true);
  assert.equal(isMountvolTargetEmpty('The system cannot find the file specified.'), true);
});

test('silence also means no volume', () => {
  assert.equal(isMountvolTargetEmpty(''), true);
  assert.equal(isMountvolTargetEmpty('\r\n'), true);
});

test('GUID detection is case-insensitive and tolerates other text around it', () => {
  const noisy = `Espaço de volume no dispositivo ${BS}${BS}?${BS}volume{ABC12345-0000-1111-2222-333344445555}${BS}`;
  assert.equal(isMountvolTargetEmpty(noisy), false);
});

test('a stale letter is reported stale, a real one is not', () => {
  // The orphan case: service gone, error sentence printed.
  assert.equal(isMountvolTargetEmpty('O sistema não pode encontrar o arquivo especificado.'), true);
  // A healthy mount must never be released.
  assert.equal(isMountvolTargetEmpty(`${BS}${BS}?${BS}Volume{35288651-0406-4ed2-be4e-55077e80856f}${BS}`), false);
});
