'use strict';

// Regression contract for the v1.4.0-dev.88/89 upload blocker:
// placeholders.rs rejects any `setInSyncState` / `notifyShellItem` path containing `:`.
// Both CfApiRemoteBridge.setInSyncState and createFolderStatusCallbacks must always
// send SyncRoot-relative forward-slash paths and fail explicitly on out-of-root paths.

const test = require('node:test');
const assert = require('node:assert/strict');

const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');
const { createFolderStatusCallbacks } = require('../src/main/cfapi-helpers');

function makeRemoteBridge(sent, syncRootPath = 'C:\\Users\\Test\\TeleVault\\SyncRoot') {
  return new CfApiRemoteBridge({
    syncRootPath,
    baseUrl: 'http://127.0.0.1:1',
    token: 'test-token',
    send: async (cmd) => {
      sent.push(cmd);
      return { ok: true };
    },
    log: () => {},
  });
}

test('upload-bridge.setInSyncState converte caminho absoluto Windows/POSIX para relativo sem ":"', async () => {
  const sent = [];
  const bridge = makeRemoteBridge(sent);

  await bridge.setInSyncState('C:/Users/Test/TeleVault/SyncRoot/Outros/MegaPack/video.mp4', 2);
  await bridge.setInSyncState('c:\\users\\test\\televault\\syncroot\\Docs\\relatorio.pdf', 1);

  assert.deepEqual(sent, [
    { action: 'setInSyncState', path: 'Outros/MegaPack/video.mp4', state: 2 },
    { action: 'setInSyncState', path: 'Docs/relatorio.pdf', state: 1 },
  ]);
  assert.ok(sent.every((cmd) => !String(cmd.path).includes(':')));
});

test('upload-bridge.setInSyncState rejeita caminho fora do SyncRoot ou vazio sem chamar send', async () => {
  const sent = [];
  const bridge = makeRemoteBridge(sent);

  await assert.rejects(
    () => bridge.setInSyncState('D:\\OutroDir\\arquivo.mp4', 2),
    /inside SyncRoot/i,
  );
  await assert.rejects(
    () => bridge.setInSyncState('C:\\Users\\Test\\TeleVault\\SyncRoot', 1),
    /inside SyncRoot/i,
  );
  await assert.rejects(
    () => bridge.setInSyncState('', 1),
    /inside SyncRoot/i,
  );
  assert.equal(sent.length, 0);
});

test('createFolderStatusCallbacks converte paths absolutos em setInSyncState e notifyShellItem', async () => {
  const sent = [];
  const root = 'C:\\Users\\Test\\TeleVault\\SyncRoot';
  const cbs = createFolderStatusCallbacks(async (cmd) => {
    sent.push(cmd);
    return {};
  }, () => {}, root);

  await cbs.setInSyncState(`${root}\\Outros\\Pasta`, true);
  await cbs.setInSyncState('C:/Users/Test/TeleVault/SyncRoot/Docs/Sub/', false);
  await cbs.notifyShellItem(`${root}\\Docs`);
  await cbs.notifyShellItem(root);

  assert.deepEqual(sent, [
    { action: 'setInSyncState', path: 'Outros/Pasta', state: 1 },
    { action: 'setInSyncState', path: 'Docs/Sub', state: 2 },
    { action: 'notifyShellItem', path: 'Docs', isDir: true },
    { action: 'notifyShellItem', path: '', isDir: true },
  ]);
  assert.ok(sent.every((cmd) => !String(cmd.path).includes(':')));
});

test('createFolderStatusCallbacks nunca envia path absoluto fora do SyncRoot ou sem syncRootPath', async () => {
  const sent = [];
  const root = 'C:\\Users\\Test\\TeleVault\\SyncRoot';
  const withRoot = createFolderStatusCallbacks(async (cmd) => { sent.push(cmd); }, () => {}, root);
  const withoutRoot = createFolderStatusCallbacks(async (cmd) => { sent.push(cmd); });

  await assert.rejects(() => withRoot.setInSyncState('D:\\Externo\\Pasta', true), /inside SyncRoot/i);
  await assert.rejects(() => withRoot.setInSyncState(root, true), /non-empty/i);
  await assert.rejects(() => withRoot.notifyShellItem('D:\\Externo\\Pasta'), /inside SyncRoot/i);
  await assert.rejects(() => withoutRoot.setInSyncState('C:/SyncRoot/Docs', true), /safe relative path/i);
  await assert.rejects(() => withoutRoot.notifyShellItem('C:\\SyncRoot\\Docs'), /safe relative path/i);

  assert.equal(sent.length, 0);
});
