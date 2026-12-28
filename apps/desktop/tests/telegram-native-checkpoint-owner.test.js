'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { createTelegramUploadPlan } = require('../src/telegram/upload-plan');

test('_uploadParts com ownership Rust consome resumedParts e não cria tracker TypeScript concorrente', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tv-rust-checkpoint-owner-'));
  try {
    const size = 10 * 1024 * 1024 + 3;
    const filename = path.join(directory, 'large.bin');
    await writeFile(filename, Buffer.alloc(size, 0x31));
    const storage = new TelegramStorage({
      apiId: 1,
      apiHash: 'x',
      partCheckpointDir: path.join(directory, 'parts'),
      partCheckpointKeyProvider: {
        async resolveKey() {
          return { kid: 'cp-hmac-v2', key: Buffer.alloc(32, 0x5a) };
        },
      },
      log() {},
    });
    storage._mediaPool = new MediaDcConnectionPool({
      client: { getSender: async () => sender },
      lanes: 2,
      minIntervalMs: 0,
      startIntervalMs: 0,
      jitterMs: 0,
    });
    const sent = [];
    const confirmed = [];
    const sender = {
      isConnected: () => true,
      async send(request) { sent.push(request.filePart); },
    };
    const plan = await createTelegramUploadPlan({
      localPath: filename,
      size,
      name: 'large.bin',
      configuredPartSizeKib: 512,
      ownerId: 'primary',
      dcId: 0,
      checkpointEnabled: true,
    });

    const handle = await storage._uploadParts(
      filename,
      size,
      'large.bin',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (partIndex) => {
        assert.ok(sent.includes(partIndex), 'part must be remotely accepted before Rust confirmation');
        confirmed.push(partIndex);
      },
      { plan, resumedParts: [0, 2], checkpointOwner: 'rust' },
    );

    assert.equal(handle.parts, plan.partCount);
    assert.deepEqual(sent.slice().sort((a, b) => a - b), Array.from({ length: plan.partCount }, (_, index) => index).filter((index) => index !== 0 && index !== 2));
    assert.deepEqual(confirmed.slice().sort((a, b) => a - b), sent.slice().sort((a, b) => a - b));
    const checkpointFiles = await readdir(storage._partCheckpointStore.checkpointDir).catch(() => []);
    assert.equal(checkpointFiles.some((name) => name.endsWith('.part-cp.json')), false,
      'TypeScript must not write a competing sparse checkpoint in Rust-owned mode');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
