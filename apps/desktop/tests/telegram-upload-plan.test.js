'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createTelegramUploadPlan } = require('../src/telegram/upload-plan');

test('TelegramUploadPlan keeps one deterministic identity across the Rust and TypeScript adapters', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tv-upload-plan-'));
  try {
    const localPath = path.join(directory, 'large.bin');
    await writeFile(localPath, Buffer.alloc(10 * 1024 * 1024 + 7, 0x5a));
    const options = {
      localPath,
      size: 10 * 1024 * 1024 + 7,
      name: 'large.bin',
      configuredPartSizeKib: 512,
      ownerId: 'bot-7',
      dcId: 4,
      checkpointEnabled: true,
    };

    const first = await createTelegramUploadPlan(options);
    const second = await createTelegramUploadPlan(options);
    assert.equal(first.fileIdString, second.fileIdString);
    assert.equal(first.contentSha256, second.contentSha256);
    assert.equal(first.trackParts, true);
    assert.equal(first.partCount, Math.ceil(options.size / first.partSize));
    assert.equal(first.ownerId, 'bot-7');
    assert.equal(first.dcId, 4);
    assert.ok(Object.isFrozen(first), 'the shared upload plan must be immutable');

    const otherOwner = await createTelegramUploadPlan({ ...options, ownerId: 'primary' });
    assert.notEqual(otherOwner.fileIdString, first.fileIdString);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('TelegramUploadPlan preserves the legacy non-checkpointed path for small uploads', async () => {
  const plan = await createTelegramUploadPlan({
    localPath: path.join(tmpdir(), 'not-read-for-small-upload.bin'),
    size: 1024,
    name: 'small.bin',
    configuredPartSizeKib: 512,
    checkpointEnabled: true,
  });
  assert.equal(plan.trackParts, false);
  assert.equal(plan.contentSha256, '');
  assert.equal(plan.partCount, 1);
});

test('TelegramUploadPlan rejects invalid sizes and files exceeding Telegram part limits', async () => {
  await assert.rejects(
    createTelegramUploadPlan({
      localPath: 'unused',
      size: -1,
      name: 'invalid.bin',
      configuredPartSizeKib: 512,
      checkpointEnabled: false,
    }),
    /non-negative safe integer/,
  );
  await assert.rejects(
    createTelegramUploadPlan({
      localPath: 'unused',
      size: Number.MAX_SAFE_INTEGER,
      name: 'too-large.bin',
      configuredPartSizeKib: 512,
      checkpointEnabled: false,
    }),
    /limite do Telegram/,
  );
});
