'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const { CfApiRuntime } = require('../src/main/cfapi-runtime');

test('runtime forceLocalScan preserves completed/busy/failed/stopped/unavailable outcomes', async () => {
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._running = true;
  for (const status of ['completed', 'busy', 'failed', 'stopped']) {
    runtime._periodicScanner = { async runOnce() { return status; } };
    assert.equal(await runtime.forceLocalScan(), status);
  }
  runtime._running = false;
  assert.equal(await runtime.forceLocalScan(), 'unavailable');
});

test('Force Local Cloud Sync IPC returns only completed/busy and rejects failed/stopped outcomes', async (t) => {
  const systemActionsPath = path.join(__dirname, '../src/main/ipc/system-actions.js');
  const originalLoad = Module._load;
  const mockElectron = { app: {}, dialog: {}, shell: {} };
  delete require.cache[systemActionsPath];
  Module._load = function(request) {
    if (request === 'electron') return mockElectron;
    return originalLoad.apply(this, arguments);
  };
  let forceSyncHandler;
  try {
    ({ handleForceLocalCloudSync: forceSyncHandler } = require(systemActionsPath));
  } finally {
    Module._load = originalLoad;
    delete require.cache[systemActionsPath];
  }

  for (const status of ['completed', 'busy']) {
    const result = await forceSyncHandler({ bootstrap: { getCfApiRuntime: () => ({ async forceLocalScan() { return status; } }) } });
    assert.deepEqual(result, { status });
  }
  for (const [status, message] of [
    ['failed', /falhou/],
    ['stopped', /cancelada/],
    ['unavailable', /não está conectada/],
  ]) {
    await assert.rejects(
      () => forceSyncHandler({ bootstrap: { getCfApiRuntime: () => ({ async forceLocalScan() { return status; } }) } }),
      message,
    );
  }
});

test('FilesView reports success only for completed local-to-cloud scan', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = { TeleVaultUI: { Formatters: {} }, setTimeout, clearTimeout, Map, console };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const FilesView = context.TeleVaultUI.FilesView;
  for (const [status, expectedToast] of [
    ['completed', 'Verificação local → nuvem concluída'],
    ['busy', 'Verificação local → nuvem não iniciada'],
  ]) {
    const view = Object.create(FilesView.prototype);
    const messages = [];
    view._dom = { byId: () => ({}) };
    view._ipc = { call: async () => ({ status }) };
    view._showFileToast = (message) => messages.push(message);
    await view._forceLocalCloudSync();
    assert.equal(messages.length, 1);
    assert.match(messages[0], new RegExp(expectedToast));
    assert.match(messages[0], /não baixa alterações da nuvem/);
  }
  for (const status of ['failed', 'stopped']) {
    const view = Object.create(FilesView.prototype);
    const messages = [];
    view._dom = { byId: () => ({}) };
    view._ipc = { call: async () => null };
    view._showFileToast = (message) => messages.push(message);
    await view._forceLocalCloudSync();
    assert.deepEqual(messages, [], `IPC failure for ${status} must not show success`);
  }
});
