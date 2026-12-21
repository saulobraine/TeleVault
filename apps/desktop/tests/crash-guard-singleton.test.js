'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { setupCrashGuard } = require('../src/main/crash-guard.js');

test('crash guard instala apenas um par de listeners por processo', () => {
  const uncaughtBefore = process.listenerCount('uncaughtException');
  const rejectionBefore = process.listenerCount('unhandledRejection');
  const crashDir = path.join(os.tmpdir(), 'televault-crash-guard-test');

  setupCrashGuard(() => {}, crashDir);
  setupCrashGuard(() => {}, crashDir);

  assert.equal(process.listenerCount('uncaughtException'), uncaughtBefore + 1);
  assert.equal(process.listenerCount('unhandledRejection'), rejectionBefore + 1);
});
