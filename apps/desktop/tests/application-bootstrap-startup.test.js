'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { observeRendererReadyNotice } = require('../src/main/renderer-ready-notice');

function makeBinding(targetContents, sendWarning, timeoutMs = 5) {
  const ipc = new EventEmitter();
  const logs = [];
  const dispose = observeRendererReadyNotice((onReady) => {
    const listener = (event) => onReady(event.sender);
    ipc.on('renderer-startup-ready', listener);
    return () => ipc.removeListener('renderer-startup-ready', listener);
  }, targetContents, sendWarning, (line) => logs.push(line), timeoutMs);
  return { ipc, logs, dispose };
}

test('late renderer-app-ready after timeout still sends the preserved-profile warning exactly once', async () => {
  const targetContents = {};
  let warningCalls = 0;
  const fakeBootstrap = { _sendLegacyProfileWarning() { warningCalls++; } };
  const { ipc, logs, dispose } = makeBinding(targetContents, () => fakeBootstrap._sendLegacyProfileWarning());
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.ok(logs.some((line) => /stage=renderer-app-ready event=timeout/.test(line)));
  assert.equal(ipc.listenerCount('renderer-startup-ready'), 1, 'diagnostic timeout must keep listener armed');

  ipc.emit('renderer-startup-ready', { sender: {} });
  assert.equal(warningCalls, 0, 'handshake from another renderer must be ignored');
  ipc.emit('renderer-startup-ready', { sender: targetContents });
  ipc.emit('renderer-startup-ready', { sender: targetContents });

  assert.equal(warningCalls, 1, '_sendLegacyProfileWarning must run once for this window');
  assert.equal(ipc.listenerCount('renderer-startup-ready'), 0, 'successful handshake removes its listener');
  assert.ok(logs.some((line) => /stage=renderer-app-ready event=end .*late=true/.test(line)));
  dispose();
});

test('closing the window disposes a still-pending renderer readiness listener', async () => {
  const window = new EventEmitter();
  const targetContents = {};
  let warningCalls = 0;
  const fakeBootstrap = { _sendLegacyProfileWarning() { warningCalls++; } };
  const { ipc, dispose } = makeBinding(targetContents, () => fakeBootstrap._sendLegacyProfileWarning(), 60_000);
  window.once('closed', dispose);
  assert.equal(ipc.listenerCount('renderer-startup-ready'), 1);
  window.emit('closed');
  assert.equal(ipc.listenerCount('renderer-startup-ready'), 0, 'closed must not leak a global IPC listener');
  ipc.emit('renderer-startup-ready', { sender: targetContents });
  assert.equal(warningCalls, 0, 'a closed window cannot receive the warning');
});
