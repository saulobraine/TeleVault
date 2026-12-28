'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  decryptIndexPayloadWithRustRead,
  isRustIndexReadEnabled,
} = require('../src/crypto/index-read');

function withReadFlag(value, run) {
  const previous = process.env.TELEVAULT_RUST_CORE_INDEX_READ;
  if (value === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_READ;
  else process.env.TELEVAULT_RUST_CORE_INDEX_READ = value;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (previous === undefined) delete process.env.TELEVAULT_RUST_CORE_INDEX_READ;
      else process.env.TELEVAULT_RUST_CORE_INDEX_READ = previous;
    });
}

test('Rust index read is opt-in and disabled by default', async () => {
  await withReadFlag(undefined, async () => {
    assert.equal(isRustIndexReadEnabled(), false);
    let loads = 0;
    let decrypts = 0;
    const result = await decryptIndexPayloadWithRustRead(
      Buffer.alloc(32, 1),
      Buffer.from('payload'),
      async () => { decrypts += 1; return { nodes: [] }; },
      () => { loads += 1; throw new Error('must not load'); },
    );
    assert.deepEqual(result, { nodes: [] });
    assert.equal(loads, 0);
    assert.equal(decrypts, 1);
  });
});

test('Rust index read returns native result only after TypeScript parity and clears temporary buffers', async () => {
  await withReadFlag('1', async () => {
    const masterKey = Buffer.alloc(32, 0x5a);
    const payload = Buffer.from('encrypted-index-payload');
    const nativePlaintext = Buffer.from(JSON.stringify({ nodes: [{ path: '/' }], rev: 4 }));
    const originalKey = Buffer.from(masterKey);
    const originalPayload = Buffer.from(payload);
    let nativeKey;
    let nativePayload;
    let typescriptCalls = 0;
    const result = await decryptIndexPayloadWithRustRead(
      masterKey,
      payload,
      async () => { typescriptCalls += 1; return { rev: 4, nodes: [{ path: '/' }] }; },
      () => ({
        decryptIndexPayload: async (key, encrypted) => {
          nativeKey = key;
          nativePayload = encrypted;
          return nativePlaintext;
        },
      }),
    );

    assert.deepEqual(result, { nodes: [{ path: '/' }], rev: 4 });
    assert.equal(typescriptCalls, 1);
    assert.deepEqual(masterKey, originalKey);
    assert.deepEqual(payload, originalPayload);
    assert.deepEqual(nativeKey, Buffer.alloc(32));
    assert.deepEqual(nativePayload, Buffer.alloc(payload.length));
    assert.deepEqual(nativePlaintext, Buffer.alloc(nativePlaintext.length));
  });
});

test('Rust index read falls back to TypeScript on semantic mismatch', async () => {
  await withReadFlag('1', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = () => { throw new Error('console.warn must not be called'); };
    try {
      const typescript = { nodes: [{ path: '/typescript' }] };
      const result = await decryptIndexPayloadWithRustRead(
        Buffer.alloc(32, 2),
        Buffer.from('payload'),
        async () => typescript,
        () => ({
          decryptIndexPayload: async () => Buffer.from(JSON.stringify({ nodes: [{ path: '/rust' }] })),
        }),
        (message) => warnings.push(message),
      );
      assert.equal(result, typescript);
      assert.ok(warnings.length <= 1);
    } finally {
      console.warn = originalWarn;
    }
  });
});

test('Rust index read falls back when the native module is unavailable', async () => {
  await withReadFlag('1', async () => {
    let fallbackCalls = 0;
    const result = await decryptIndexPayloadWithRustRead(
      Buffer.alloc(32, 3),
      Buffer.from('payload'),
      async () => { fallbackCalls += 1; return { nodes: ['typescript'] }; },
      () => { throw new Error('native unavailable'); },
    );
    assert.deepEqual(result, { nodes: ['typescript'] });
    assert.equal(fallbackCalls, 1);
  });
});

test('Rust index read falls back when native plaintext is not valid JSON', async () => {
  await withReadFlag('1', async () => {
    let fallbackCalls = 0;
    const result = await decryptIndexPayloadWithRustRead(
      Buffer.alloc(32, 4),
      Buffer.from('payload'),
      async () => { fallbackCalls += 1; return { nodes: ['typescript'] }; },
      () => ({ decryptIndexPayload: async () => Buffer.from('not-json') }),
    );
    assert.deepEqual(result, { nodes: ['typescript'] });
    assert.equal(fallbackCalls, 1);
  });
});


test('real Rust read candidate preserves TVLT1 parity when the native module is available', async (t) => {
  const { loadRustCore } = require('../src/native/rust-core');
  const { encryptIndexPayloadAsync, decryptIndexPayloadAsync } = require('../src/crypto');
  try {
    loadRustCore();
  } catch {
    t.skip('Rust N-API binary is built by the Windows/MSVC CI gate');
    return;
  }

  await withReadFlag('1', async () => {
    const masterKey = Buffer.alloc(32, 0x5a);
    const index = { app: 'televault', nodes: [{ path: '/', type: 'dir' }], meta: { rev: 9 } };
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

test('Rust read does not hide TypeScript authentication or parsing failures', async () => {
  await withReadFlag('1', async () => {
    await assert.rejects(
      decryptIndexPayloadWithRustRead(
        Buffer.alloc(32, 5),
        Buffer.from('payload'),
        async () => { throw new Error('TypeScript authentication failed'); },
        () => ({ decryptIndexPayload: async () => Buffer.from(JSON.stringify({ nodes: [] })) }),
      ),
      /TypeScript authentication failed/,
    );
  });
});
