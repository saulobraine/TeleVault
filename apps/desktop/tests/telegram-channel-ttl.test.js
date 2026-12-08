'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectAutoDelete } = require('../src/telegram/channel-ttl');
const { assertChannelUploadSafe, HeadlessSyncBlockedError } = require('../src/cfapi/sync-headless-runtime');

test('inspectAutoDelete reads TTL and never mutates the channel', async () => {
  const invocations = [];
  const client = {
    async invoke(req) {
      invocations.push(req.className);
      if (req.className === 'channels.GetFullChannel') return { fullChat: { ttlPeriod: 86400 } };
      return { updates: [] };
    },
  };
  const state = await inspectAutoDelete(client, { channelId: 1n, accessHash: 2n });
  assert.deepEqual(state, { active: true, ttlPeriod: 86400 });
  assert.ok(!invocations.includes('messages.SetHistoryTTL'), 'inspection must never call SetHistoryTTL');
  assert.deepEqual(invocations, ['channels.GetFullChannel']);
});

test('inspectAutoDelete reports inactive for a zero TTL', async () => {
  const client = { async invoke() { return { fullChat: { ttlPeriod: 0 } }; } };
  assert.deepEqual(await inspectAutoDelete(client, {}), { active: false, ttlPeriod: 0 });
});

test('inspectAutoDelete reports unknown (null) when the read fails, and never mutates', async () => {
  let setCalls = 0;
  const client = {
    async invoke(req) {
      if (req.className === 'messages.SetHistoryTTL') setCalls++;
      throw Object.assign(new Error('FLOOD_WAIT'), { errorMessage: 'FLOOD_WAIT_5' });
    },
  };
  const state = await inspectAutoDelete(client, {});
  assert.deepEqual(state, { active: false, ttlPeriod: null });
  assert.equal(setCalls, 0);
});

test('execute upload-safety gate fails closed on active/unknown TTL and never mutates the channel', async () => {
  // Active TTL: the gate must refuse before any upload/job start.
  assert.throws(() => assertChannelUploadSafe({ active: true, ttlPeriod: 86400 }),
    (e) => e instanceof HeadlessSyncBlockedError && e.code === 'headless-channel-ttl-active');
  // Unknown TTL (read failure): also refused, since we cannot prove auto-delete is off.
  assert.throws(() => assertChannelUploadSafe({ active: false, ttlPeriod: null }),
    (e) => e.code === 'headless-channel-ttl-unknown');
  // Known-off: allowed.
  assert.doesNotThrow(() => assertChannelUploadSafe({ active: false, ttlPeriod: 0 }));

  // End-to-end: a client whose TTL read reports active must yield a failing gate with
  // zero SetHistoryTTL calls (read-only inspection, then fail closed).
  const invocations = [];
  const client = {
    async invoke(req) {
      invocations.push(req.className);
      if (req.className === 'channels.GetFullChannel') return { fullChat: { ttlPeriod: 7200 } };
      return { updates: [] };
    },
  };
  const state = await inspectAutoDelete(client, {});
  assert.throws(() => assertChannelUploadSafe(state), (e) => e.code === 'headless-channel-ttl-active');
  assert.ok(!invocations.includes('messages.SetHistoryTTL'), 'fail-closed path must never mutate the channel');
});
