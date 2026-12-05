'use strict';
// Regression: startup must pick a usable drive letter instead of failing.
// These exercise the real chooseFreeLetter, not a copy of its rules.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { chooseFreeLetter } = require(path.join(ROOT, 'src/mount/drive-letters.js'));

const noBusy = () => false;
const busyOnly = (...letters) => (l) => letters.includes(l);

test('keeps the saved letter when it is free', () => {
  assert.equal(chooseFreeLetter(['V', 'T'], noBusy, ['T', 'V', 'Z']), 'V');
});

test('falls back to T: when the saved letter is taken', () => {
  assert.equal(chooseFreeLetter(['V', 'T'], busyOnly('V'), ['T', 'Z']), 'T');
});

test('falls back to any free letter when saved and T: are both taken', () => {
  assert.equal(chooseFreeLetter(['V', 'T'], busyOnly('V', 'T'), ['Z', 'Y']), 'Y');
});

test('returns null when nothing is free, so the caller reports a real error', () => {
  assert.equal(chooseFreeLetter(['V', 'T'], () => true, []), null);
});

test('a busy saved letter never blocks startup', () => {
  // The requirement: open the app even when T: is unavailable.
  const chosen = chooseFreeLetter(['T', 'T'], busyOnly('T'), ['X', 'W']);
  assert.equal(chosen, 'W');
});

test('empty candidate entries are skipped rather than chosen', () => {
  assert.equal(chooseFreeLetter(['', 'T'], noBusy, ['Z']), 'T');
});
