'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleAutoStartApply } = require('../src/main/ipc/system-actions');

function ctxCapturing() {
  const calls = [];
  return {
    calls,
    ctx: {
      autoStart: {
        apply: (enabled) => {
          calls.push(enabled);
          return { ok: true };
        },
      },
    },
  };
}

test("enabled string 'false' não liga o auto-start", async () => {
  const { calls, ctx } = ctxCapturing();
  await handleAutoStartApply(ctx, 'false');
  assert.deepEqual(calls, [false]);
});

test('enabled true liga o auto-start', async () => {
  const { calls, ctx } = ctxCapturing();
  await handleAutoStartApply(ctx, true);
  assert.deepEqual(calls, [true]);
});

test('enabled ausente não liga o auto-start', async () => {
  const { calls, ctx } = ctxCapturing();
  await handleAutoStartApply(ctx, undefined);
  assert.deepEqual(calls, [false]);
});
