'use strict';

/**
 * The REAL writer probe (src/cfapi/watch-fs.ts), not a fake.
 *
 * The production bug: `isOpenForWriting` opened with 'r+', which requests write
 * access. On a dehydrated Cloud Files placeholder Windows refuses that with
 * EPERM/EACCES, the probe read it as "a writer is active", and every online-only
 * file was deferred forever — which then fed the dirty drainer and re-encrypted
 * files that had never changed.
 *
 * These tests exercise the actual filesystem, because the injected fake in
 * cfapi-write-pipeline.test.js is exactly what let the bug through.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWatchFs } = require('../src/cfapi/watch-fs');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-watch-fs-'));
}

test('probe is exported through createWatchFs and works on a plain file', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'plain.txt');
    fs.writeFileSync(file, 'payload');
    const watchFs = createWatchFs();
    assert.equal(watchFs.isOpenForWriting(file), false, 'an idle file is not being written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the probe opens for reading, never for writing', () => {
  // A read-only file proves the probe does not need write access: 'r+' would
  // fail with EACCES/EPERM on Windows and be misread as "a writer holds it".
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'readonly.txt');
    fs.writeFileSync(file, 'payload');
    fs.chmodSync(file, 0o444);
    const watchFs = createWatchFs();
    assert.equal(watchFs.isOpenForWriting(file), false, 'a read-only file is not a write in progress');
  } finally {
    fs.chmodSync(path.join(dir, 'readonly.txt'), 0o666);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file is not reported as being written', () => {
  const dir = tmpDir();
  try {
    const watchFs = createWatchFs();
    assert.equal(watchFs.isOpenForWriting(path.join(dir, 'absent.bin')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a permission failure is not a writer', () => {
  // Same code path the Windows placeholder hits: the open fails, but not because
  // someone is writing. It must NOT become a deferral.
  const dir = tmpDir();
  const locked = path.join(dir, 'locked.bin');
  fs.writeFileSync(locked, 'x');
  const watchFs = createWatchFs();
  try {
    if (process.platform !== 'win32') fs.chmodSync(locked, 0o000);
    assert.equal(watchFs.isOpenForWriting(locked), false, 'EACCES is not a sharing violation');
  } finally {
    try { fs.chmodSync(locked, 0o666); } catch { /* best effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EPERM (dehydrated placeholder) is NOT a writer, unlike the old r+ probe', () => {
  // The production failure: 'r+' on a dehydrated Cloud Files placeholder returned
  // EPERM/EACCES and the old code turned that into "arquivo em escrita". The new
  // probe maps only EBUSY to a writer and opens for read, never write.
  const fsMod = require('node:fs');
  const original = fsMod.openSync;
  let mode = null;
  fsMod.openSync = (target, flags) => {
    mode = flags;
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  };
  try {
    const watchFs = createWatchFs();
    assert.equal(watchFs.isOpenForWriting(path.join(tmpDir(), 'placeholder.mp4')), false, 'EPERM must not defer the file');
    assert.equal(mode, 'r', 'the probe must never request write access');
  } finally {
    fsMod.openSync = original;
  }
});

test('EBUSY (a real sharing violation) IS a writer', () => {
  const fsMod = require('node:fs');
  const original = fsMod.openSync;
  fsMod.openSync = () => {
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  };
  try {
    const watchFs = createWatchFs();
    assert.equal(watchFs.isOpenForWriting(path.join(tmpDir(), 'writing.bin')), true, 'a held file must still defer');
  } finally {
    fsMod.openSync = original;
  }
});
