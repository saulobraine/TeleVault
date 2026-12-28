'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isRustIndexShadowEnabled,
  areIndexJsonEquivalent,
  validateRustIndexEncryptionShadow,
  validateRustIndexDecryptionShadow,
} = require('../src/crypto/index-shadow');
const { loadRustCore } = require('../src/native/rust-core');
const { encryptIndexPayloadAsync, decryptIndexPayloadAsync } = require('../src/crypto');

test('Rust/TypeScript JSON parity ignores object key order but preserves array order and values', () => {
  assert.equal(areIndexJsonEquivalent({ z: 1, a: { y: 2, x: 3 } }, { a: { x: 3, y: 2 }, z: 1 }), true);
  assert.equal(areIndexJsonEquivalent({ items: [1, 2] }, { items: [2, 1] }), false);
  assert.equal(areIndexJsonEquivalent({ value: 1 }, { value: '1' }), false);
});

test('Rust index shadow mode is opt-in and disabled for every value except 1', () => {
  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
  try {
    delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    assert.equal(isRustIndexShadowEnabled(), false);
    process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = 'true';
    assert.equal(isRustIndexShadowEnabled(), false);
    process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = '1';
    assert.equal(isRustIndexShadowEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    else process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = previous;
  }
});

test('real Rust index shadow compares both directions when the native module is available', async (t) => {
  try {
    loadRustCore();
  } catch {
    t.skip('Rust N-API binary is built by the Windows/MSVC CI gate');
    return;
  }

  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
  const originalWarn = console.warn;
  const warnings = [];
  const masterKey = Buffer.alloc(32, 0x5a);
  const index = { app: 'televault', nodes: [{ path: '/', type: 'dir' }], meta: { rev: 7 } };
  try {
    process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = '1';
    console.warn = (message) => warnings.push(message);
    const encrypted = await encryptIndexPayloadAsync(masterKey, index);
    assert.deepEqual(await decryptIndexPayloadAsync(masterKey, encrypted), index);
    assert.deepEqual(warnings, []);
  } finally {
    masterKey.fill(0);
    console.warn = originalWarn;
    if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    else process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = previous;
  }
});

test('enabled Rust index shadow contains native load failures and does not fail the vault operation', async () => {
  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = () => { throw new Error('console.warn must not be called'); };
  try {
    process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = '1';
    await assert.doesNotReject(() => validateRustIndexDecryptionShadow(
      Buffer.alloc(32, 1),
      { nodes: [] },
      Buffer.from('not-a-real-native-payload'),
      (message) => warnings.push(message),
    ));
    assert.ok(warnings.length <= 1);
  } finally {
    console.warn = originalWarn;
    if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    else process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = previous;
  }
});

test('disabled Rust index shadow never loads native code or changes the TypeScript path', async () => {
  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
  try {
    delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    await assert.doesNotReject(() => validateRustIndexEncryptionShadow(
      Buffer.alloc(32, 1),
      '{"nodes":[]}',
      Buffer.from('typescript-payload'),
      () => ({ nodes: [] }),
    ));
    await assert.doesNotReject(() => validateRustIndexDecryptionShadow(
      Buffer.alloc(32, 1),
      { nodes: [] },
      Buffer.from('typescript-payload'),
    ));
  } finally {
    if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW;
    else process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW = previous;
  }
});
