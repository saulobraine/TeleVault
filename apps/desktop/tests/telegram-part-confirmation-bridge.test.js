'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');

test('_uploadParts notifica a bridge somente depois da confirmação MTProto', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-rust-bridge-'));
  try {
    const payload = randomBytes(1024 * 1024 + 13);
    const filename = path.join(dir, 'bridge.bin');
    await writeFile(filename, payload);

    const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const confirmedByGramJs = [];
    const deliveredToBridge = [];
    storage._mediaPool = new MediaDcConnectionPool({
      client: { getSender: async () => sender },
      lanes: 2,
      minIntervalMs: 0,
      startIntervalMs: 0,
      jitterMs: 0,
    });
    const sender = {
      isConnected: () => true,
      async send(request) {
        // The RPC must have resolved before the bridge callback is invoked.
        await new Promise((resolve) => setImmediate(resolve));
        confirmedByGramJs.push(request.filePart);
      },
    };

    const handle = await storage._uploadParts(
      filename,
      payload.length,
      'bridge.bin',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (partIndex) => {
        assert.ok(confirmedByGramJs.includes(partIndex), 'bridge cannot observe an unconfirmed part');
        deliveredToBridge.push(partIndex);
      },
    );

    assert.equal(handle.parts, 3);
    assert.deepEqual(deliveredToBridge.slice().sort((a, b) => a - b), [0, 1, 2]);
    assert.deepEqual(confirmedByGramJs.slice().sort((a, b) => a - b), [0, 1, 2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts não notifica a bridge quando o RPC da parte falha', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-rust-bridge-fail-'));
  try {
    const filename = path.join(dir, 'bridge-fail.bin');
    await writeFile(filename, randomBytes(1024));
    const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const deliveredToBridge = [];
    const sender = {
      isConnected: () => true,
      async send() { throw Object.assign(new Error('SESSION_REVOKED'), { errorMessage: 'SESSION_REVOKED' }); },
    };
    storage._mediaPool = new MediaDcConnectionPool({
      client: { getSender: async () => sender },
      lanes: 1,
      minIntervalMs: 0,
      startIntervalMs: 0,
      jitterMs: 0,
    });

    await assert.rejects(
      storage._uploadParts(
        filename,
        1024,
        'bridge-fail.bin',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (partIndex) => deliveredToBridge.push(partIndex),
      ),
      /SESSION_REVOKED/,
    );
    assert.deepEqual(deliveredToBridge, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('_uploadParts propaga falha da bridge para não avançar sem confirmação durável do Rust', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-rust-bridge-backpressure-'));
  try {
    const filename = path.join(dir, 'bridge-backpressure.bin');
    await writeFile(filename, randomBytes(1024));
    const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const sent = [];
    const sender = {
      isConnected: () => true,
      async send(request) { sent.push(request.filePart); },
    };
    storage._mediaPool = new MediaDcConnectionPool({
      client: { getSender: async () => sender },
      lanes: 1,
      minIntervalMs: 0,
      startIntervalMs: 0,
      jitterMs: 0,
    });

    await assert.rejects(
      storage._uploadParts(
        filename,
        1024,
        'bridge-backpressure.bin',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => { throw new Error('Rust progress channel unavailable'); },
      ),
      /Rust progress channel unavailable/,
    );
    assert.equal(sent.length, 1, 'a failed bridge confirmation must stop the worker');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
