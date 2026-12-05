'use strict';
// Regression: driveExists must accept "T", "T:" and absolute paths alike.
// The old code appended ":\" unconditionally, so the mount wait loop probed
// "T::\" — a path Windows never resolves — and spun until timeout while the
// drive was in fact mounted.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { driveRootPath } = require(path.join(ROOT, 'src/mount/drive-letters.js'));

const BS = String.fromCharCode(92);

test('bare letter becomes a root path', () => {
  assert.equal(driveRootPath('T'), `T:${BS}`);
  assert.equal(driveRootPath('z'), `Z:${BS}`);
});

test('letter with colon does not get a second colon', () => {
  const result = driveRootPath('T:');
  assert.equal(result, `T:${BS}`);
  assert.doesNotMatch(result, /::/, 'nunca deve produzir "T::"');
});

test('already-rooted path passes through unchanged', () => {
  assert.equal(driveRootPath(`T:${BS}`), `T:${BS}`);
});

test('absolute directory path is preserved', () => {
  const dir = `C:${BS}Users${BS}admin`;
  assert.equal(driveRootPath(dir), dir, 'não deve colar barra nem segunda letra');
});

test('empty input yields empty output instead of a bogus root', () => {
  assert.equal(driveRootPath(''), '');
});

test('the mount wait probe path is the real root for every caller shape', () => {
  // waitForMount passes opts.mountTarget ("T:"), mounter passes cleanLetter ("T").
  assert.equal(driveRootPath('T:'), driveRootPath('T'), 'as duas formas devem convergir');
  assert.notEqual(driveRootPath('T:'), `T::${BS}`);
});
