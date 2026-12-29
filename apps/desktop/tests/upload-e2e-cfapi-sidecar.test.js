'use strict';

// Nivel 2 — E2E real com sidecar Windows CfAPI (televault-cfapi.exe).
// Gateado por TELEVAULT_CFAPI_E2E=1 para nao quebrar CI headless.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('upload E2E CfAPI sidecar: setInSyncState(not-in-sync) -> upload -> setInSyncState(in-sync) -> fetchPlaceholders', {
  skip: process.env.TELEVAULT_CFAPI_E2E !== '1' ? 'set TELEVAULT_CFAPI_E2E=1 to run against Windows Cloud Files API' : false,
}, async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows Cloud Files API is Windows-only');

  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav/server');
  const { CfApiManager } = require('../src/cfapi');
  const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-upload-cfapi-e2e-'));
  const root = path.join(tempDir, 'SyncRoot');
  let indexStore = null;
  let driveServer = null;
  let manager = null;

  t.after(async () => {
    if (indexStore) clearTimeout(indexStore._saveTimer);
    if (manager) {
      await manager.sendCommand({ action: 'removeSyncRoot', path: root }).catch(() => {});
      await manager.shutdown().catch(() => {});
    }
    if (driveServer) await driveServer.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  fs.mkdirSync(root, { recursive: true });

  const uploaded = [];
  const logs = [];
  const masterKey = crypto.randomBytes(32);
  indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  indexStore.mkdir('/Docs');
  driveServer = new DriveServer({
    index: indexStore,
    storage: {
      async *readRange() { yield Buffer.from('payload-e2e'); },
      async uploadFile(localPath, displayName) {
        const size = typeof localPath === 'string' && fs.existsSync(localPath)
          ? fs.statSync(localPath).size
          : 0;
        uploaded.push({ name: displayName || String(localPath), size });
        return { msgId: 100 + uploaded.length, size, encSize: size };
      },
      async deleteMessages() {},
    },
    tmpDir: tempDir,
    token: 'upload-e2e-cfapi-token',
    getMasterKey: () => masterKey,
  });

  manager = new CfApiManager({
    syncRootPath: root,
    driveServer,
    telegramStorage: {},
    indexStore,
    log: (...args) => logs.push(args.map(String).join(' ')),
  });

  const relPath = 'Docs/upload-e2e.txt';
  const absPath = path.join(root, 'Docs', 'upload-e2e.txt');
  const content = Buffer.from('hello-cfapi-upload-e2e');
  // Create directory and file before starting CfApiManager so synchronous
  // fs.mkdirSync/writeFileSync do not re-enter the active Cloud Files filter
  // while Node's event loop is blocked.
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content);

  await driveServer.start(0);
  await manager.start();

  await manager.sendCommand({
    action: 'convertFileToPlaceholder',
    path: relPath,
  });

  const remoteBridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${driveServer.port}`,
    token: 'upload-e2e-cfapi-token',
    send: (cmd) => manager.sendCommand(cmd),
    log: (...args) => logs.push(args.map(String).join(' ')),
  });

  await remoteBridge.setInSyncState(absPath, 2);
  await remoteBridge.uploadFile(absPath);
  await remoteBridge.setInSyncState(absPath, 1);

  const replies = [];
  const originalWrite = manager.writeSidecarMessage.bind(manager);
  manager.writeSidecarMessage = (payload) => {
    replies.push(payload);
    return originalWrite(payload);
  };
  await manager._handleFetchPlaceholdersRpcDebounced({
    rpc: 'fetchPlaceholders',
    reqId: 1,
    dir: 'Docs',
    pattern: '*',
  });

  assert.equal(
    logs.some((line) => line.includes('placeholder path must be a safe relative path')),
    false,
    `unexpected relative-path error in logs: ${logs.join('\n')}`,
  );
  assert.ok(uploaded.length >= 1, 'expected fake Telegram transport to receive uploaded file');
  assert.ok(replies.some((r) => r.rpcReply === 1 && r.ok === true), 'expected fetchPlaceholders ok:true reply');
});
