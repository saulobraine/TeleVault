'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  encryptIndexPayloadWithRustWrite,
  isRustIndexWriteEnabled,
} = require('../src/crypto/index-write');

function withWriteFlag(value, run) {
  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_WRITE;
  if (value === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_WRITE;
  else process.env.TELEVAULT_RUST_CORE_INDEX_WRITE = value;
  return Promise.resolve().then(run).finally(() => {
    if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_WRITE;
    else process.env.TELEVAULT_RUST_CORE_INDEX_WRITE = previous;
  });
}

test('Rust index write is opt-in and leaves TypeScript as the default writer', async () => {
  await withWriteFlag(undefined, async () => {
    assert.equal(isRustIndexWriteEnabled(), false);
    const typescriptPayload = Buffer.from('typescript-envelope');
    let loads = 0;
    const result = await encryptIndexPayloadWithRustWrite(
      Buffer.alloc(32, 1),
      { nodes: [] },
      async () => typescriptPayload,
      async () => { throw new Error('must not decrypt'); },
      () => { loads += 1; throw new Error('must not load'); },
    );
    assert.equal(result, typescriptPayload);
    assert.equal(loads, 0);
  });
});

test('Rust index write selects native envelope only after bidirectional semantic parity', async () => {
  await withWriteFlag('1', async () => {
    const index = { rev: 7, nodes: [{ path: '/' }], meta: { title: 'vault' } };
    const masterKey = Buffer.alloc(32, 0x5a);
    const nativePlaintext = Buffer.from(JSON.stringify(index));
    const nativePayload = Buffer.from('rust-envelope');
    const typescriptPayload = Buffer.from('typescript-envelope');
    let nativeKey;
    let nativeJson;
    let nativeDecryptKey;
    let nativeDecryptPayload;

    const result = await encryptIndexPayloadWithRustWrite(
      masterKey,
      index,
      async () => typescriptPayload,
      async (payload) => {
        assert.equal(payload, nativePayload);
        return { meta: { title: 'vault' }, nodes: [{ path: '/' }], rev: 7 };
      },
      () => ({
        encryptIndexPayload: async (key, json) => {
          nativeKey = key;
          nativeJson = json;
          return nativePayload;
        },
        decryptIndexPayload: async (key, payload) => {
          nativeDecryptKey = key;
          nativeDecryptPayload = payload;
          return nativePlaintext;
        },
      }),
    );

    assert.equal(result, nativePayload);
    assert.deepEqual(masterKey, Buffer.alloc(32, 0x5a));
    assert.deepEqual(nativeKey, Buffer.alloc(32));
    assert.deepEqual(nativeJson, Buffer.alloc(nativeJson.length));
    assert.deepEqual(nativeDecryptKey, Buffer.alloc(32));
    assert.deepEqual(nativeDecryptPayload, Buffer.alloc(typescriptPayload.length));
    assert.deepEqual(nativePlaintext, Buffer.alloc(nativePlaintext.length));
  });
});

test('Rust index write falls back to TypeScript when semantic parity fails', async () => {
  await withWriteFlag('1', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = () => { throw new Error('console.warn must not be called'); };
    try {
      const typescriptPayload = Buffer.from('typescript-envelope');
      const result = await encryptIndexPayloadWithRustWrite(
        Buffer.alloc(32, 2),
        { nodes: [{ path: '/expected' }] },
        async () => typescriptPayload,
        async () => ({ nodes: [{ path: '/different' }] }),
        () => ({
          encryptIndexPayload: async () => Buffer.from('rust-envelope'),
          decryptIndexPayload: async () => Buffer.from(JSON.stringify({ nodes: [{ path: '/expected' }] })),
        }),
        (message) => warnings.push(message),
      );
      assert.equal(result, typescriptPayload);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /using the TypeScript writer/);
    } finally {
      console.warn = originalWarn;
    }
  });
});

test('Rust index write falls back when the native module is unavailable', async () => {
  await withWriteFlag('1', async () => {
    const typescriptPayload = Buffer.from('typescript-envelope');
    const result = await encryptIndexPayloadWithRustWrite(
      Buffer.alloc(32, 3),
      { nodes: [] },
      async () => typescriptPayload,
      async () => ({ nodes: [] }),
      () => { throw new Error('native unavailable'); },
    );
    assert.equal(result, typescriptPayload);
  });
});

test('Rust index write propagates TypeScript writer failures', async () => {
  await withWriteFlag('1', async () => {
    await assert.rejects(
      encryptIndexPayloadWithRustWrite(
        Buffer.alloc(32, 4),
        { nodes: [] },
        async () => { throw new Error('TS encryption failed'); },
        async () => ({ nodes: [] }),
        () => { throw new Error('must not load'); },
      ),
      /TS encryption failed/,
    );
  });
});

test('real Rust write candidate preserves TVLT1 parity when the native module is available', async (t) => {
  const { loadRustCore } = require('../src/native/rust-core');
  const { encryptIndexPayloadAsync, decryptIndexPayloadAsync } = require('../src/crypto');
  try {
    loadRustCore();
  } catch {
    t.skip('Rust N-API binary is built by the Windows/MSVC CI gate');
    return;
  }

  await withWriteFlag('1', async () => {
    const masterKey = Buffer.alloc(32, 0x6b);
    const index = { app: 'televault', nodes: [{ path: '/', type: 'dir' }], meta: { rev: 12 } };
    const originalWarn = console.warn;
    const warnings = [];
    try {
      console.warn = (message) => warnings.push(message);
      const encrypted = await encryptIndexPayloadAsync(masterKey, index);
      assert.deepEqual(await decryptIndexPayloadAsync(masterKey, encrypted), index);
      assert.deepEqual(warnings, []);
    } finally {
      masterKey.fill(0);
      console.warn = originalWarn;
    }
  });
});
