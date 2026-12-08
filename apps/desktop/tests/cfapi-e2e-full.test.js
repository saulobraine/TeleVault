'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function sendNdjson(pipeName, payload) {
  return new Promise((resolve, reject) => {
    const client = net.connect(pipeName, () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    let buf = '';
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      client.end();
      resolve(JSON.parse(buf.slice(0, idx)));
    });
    client.on('error', reject);
  });
}

test('CfApiRuntime export graph integrity and clean stop() with no pending timers or handles', async (t) => {
  const cfapiRuntimeModule = require('../src/main/cfapi-runtime');
  const expectedExports = [
    'CfApiRuntime',
    'createFolderStatusCallbacks',
    'registerExplorerIntegration',
    'registerShellExtensionIfPresent',
    'collectEvictableEntries',
    'createSidecarPlaceholderOps',
    'mapUsnReasonFlags',
    'createSidecarUsnSource',
    'scanDiskEntries',
    'defaultSyncRootPath',
  ];
  for (const name of expectedExports) {
    assert.equal(typeof cfapiRuntimeModule[name], 'function', `expected export ${name} to be a function`);
  }

  const wiredSubmodules = [
    ['../src/cfapi', 'CfApiManager'],
    ['../src/cfapi/lifecycle', 'CfApiLifecycle'],
    ['../src/cfapi/upload-bridge', 'CfApiRemoteBridge'],
    ['../src/cfapi/watch-fs', 'createWatchFs'],
    ['../src/cfapi/sync-journal', 'SyncJournalStore'],
    ['../src/cfapi/reconciler', 'CfApiReconciler'],
    ['../src/cfapi/discovery', 'runBootDiscovery'],
    ['../src/cfapi/sync-exclude', 'isExcludedPath'],
    ['../src/cfapi/folder-status', 'FolderStatusAggregator'],
    ['../src/cfapi/cache-evictor', 'CacheQuotaEvictor'],
    ['../src/cfapi/navigation-pane', 'NavigationPaneHelper'],
    ['../src/cfapi/shell-socket-server', 'ShellSocketServer'],
    ['../src/cfapi/shell-ext-registrar', 'ShellExtRegistrar'],
  ];
  for (const [modPath, symbol] of wiredSubmodules) {
    const mod = require(modPath);
    assert.equal(typeof mod[symbol], 'function', `expected ${modPath}.${symbol} to be a function`);
  }

  const { CfApiRuntime } = cfapiRuntimeModule;
  const { FolderStatusAggregator } = require('../src/cfapi/folder-status');
  const { ShellSocketServer } = require('../src/cfapi/shell-socket-server');
  const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
  const { SuppressedPaths } = require('../src/cfapi/reconciler');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-runtime-clean-'));
  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  let stateChanges = 0;
  const runtime = new CfApiRuntime(
    { server: null, tg: {}, index: {}, config: { cacheSizeGB: 1 } },
    { syncRootPath: tempDir, log() {}, onStateChange: () => { stateChanges++; } },
  );

  // Calling start() when engine.server is null must return false cleanly without leaking handles.
  const started = await runtime.start();
  assert.equal(started, false);
  assert.equal(runtime.running, false);
  assert.equal(runtime.starting, false);

  const baselineHandles = process._getActiveHandles().length;

  let folderCallbacksFired = 0;
  const folderStatus = new FolderStatusAggregator({
    debounceMs: 25,
    setInSyncState: async () => { folderCallbacksFired++; },
    notifyShellItem: async () => { folderCallbacksFired++; },
  });
  folderStatus.setFileState('docs/report.txt', 'pending');

  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-unit-${process.pid}-${Date.now()}`;
  const shellSocket = new ShellSocketServer({
    pipeName,
    syncRootPath: tempDir,
    getState: async () => ({ status: 'synced', inSync: true }),
    getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
    invokeCommand: async () => {},
  });
  await shellSocket.start();

  const lifecycle = new CfApiLifecycle({
    syncRootPath: tempDir,
    fs: { watch: () => ({ close() {} }) },
    uploads: { uploadFile: async () => {}, deleteFile: async () => {}, renameFile: async () => {} },
    placeholders: { setInSyncState: async () => {} },
    suppressed: new SuppressedPaths(1000),
    retryIntervalMs: 50,
    log() {},
  });
  lifecycle.start();
  assert.equal(lifecycle.status().running, true);

  let disconnected = 0;
  const fakeManager = {
    cancelPendingCommands: () => {},
    disconnectSyncRoot: async () => { disconnected++; },
  };

  runtime._folderStatus = folderStatus;
  runtime._shellSocket = shellSocket;
  runtime._lifecycle = lifecycle;
  runtime._manager = fakeManager;
  runtime._running = true;

  await runtime.stop();

  assert.equal(runtime.running, false);
  assert.equal(runtime.starting, false);
  assert.equal(disconnected, 1);
  assert.equal(runtime._folderStatus, null);
  assert.equal(runtime._shellSocket, null);
  assert.equal(runtime._lifecycle, null);
  assert.equal(runtime._manager, null);
  assert.equal(lifecycle.status().running, false);
  assert.ok(stateChanges >= 1);

  // Confirm FolderStatusAggregator debounce timer was cancelled by dispose() inside stop().
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(folderCallbacksFired, 0);

  const afterHandles = process._getActiveHandles().length;
  assert.ok(afterHandles <= baselineHandles, `expected no leaked handles (baseline=${baselineHandles}, after=${afterHandles})`);

  // Confirm ShellSocketServer pipe is closed.
  await assert.rejects(
    sendNdjson(pipeName, { id: '1', op: 'getState', path: path.join(tempDir, 'docs', 'report.txt') }),
    (err) => err && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED'),
  );
});

test('Windows CfApi full cycle: registerSyncRoot -> ensureRootDesktopIni -> NavigationPaneHelper -> ShellSocketServer -> unregister + removeSyncRoot', {
  skip: process.env.TELEVAULT_CFAPI_E2E !== '1' ? 'set TELEVAULT_CFAPI_E2E=1 to run against Windows Cloud Files API' : false,
}, async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows Cloud Files API is Windows-only');

  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav/server');
  const { CfApiManager } = require('../src/cfapi');
  const { NavigationPaneHelper, deriveNamespaceClsid } = require('../src/cfapi/navigation-pane');
  const { ShellSocketServer } = require('../src/cfapi/shell-socket-server');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-cfapi-e2e-full-'));
  const root = path.join(tempDir, 'SyncRoot');
  fs.mkdirSync(root, { recursive: true });

  const clsid = deriveNamespaceClsid(root);
  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-e2e-${process.pid}-${Date.now()}`;
  const iconPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shell32.dll');

  const indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  indexStore.putFile('/hello.txt', {
    size: 5,
    fileId: 'cfapi-e2e-full-file',
    parts: [{ msgId: 1, size: 5, encSize: 5 }],
  });
  clearTimeout(indexStore._saveTimer);

  const driveServer = new DriveServer({
    index: indexStore,
    storage: {
      async *readRange() { yield Buffer.from('hello'); },
      async uploadFile() { throw new Error('unused'); },
      async deleteMessages() { throw new Error('unused'); },
    },
    tmpDir: tempDir,
    token: 'cfapi-e2e-full-token',
  });

  const manager = new CfApiManager({
    syncRootPath: root,
    driveServer,
    telegramStorage: {},
    indexStore,
    log() {},
  });

  const navHelper = new NavigationPaneHelper();
  const invokedCommands = [];
  const shellSocket = new ShellSocketServer({
    pipeName,
    syncRootPath: root,
    getState: async (relPath) => ({ status: 'synced', inSync: true, message: relPath }),
    getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
    invokeCommand: async (command, relPath) => {
      invokedCommands.push([command, relPath]);
    },
  });

  t.after(async () => {
    await shellSocket.stop().catch(() => {});
    await navHelper.unregister(clsid).catch(() => {});
    await manager.sendCommand({ action: 'removeSyncRoot', path: root }).catch(() => {});
    await manager.shutdown().catch(() => {});
    await driveServer.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await driveServer.start(0);
  await manager.start();

  const regStatus = await manager.sendCommand({ action: 'querySyncRootRegistration', path: root });
  assert.equal(regStatus.registered, true);
  assert.equal(regStatus.identityMatches, true);

  await manager.sendCommand({
    action: 'ensureRootDesktopIni',
    path: root,
    iconPath,
    infoTip: 'TeleVault E2E Test',
  });
  const desktopIniPath = path.join(root, 'desktop.ini');
  assert.equal(fs.existsSync(desktopIniPath), true);
  const desktopIni = fs.readFileSync(desktopIniPath, 'utf8');
  assert.match(desktopIni, /\.ShellClassInfo/);

  await navHelper.register({
    clsid,
    name: 'TeleVault E2E Test',
    syncRootPath: root,
    iconPath,
  });
  const hkcuClsidKey = `HKCU\\Software\\Classes\\CLSID\\${clsid}`;
  const { stdout: regOut } = await execFileAsync('reg.exe', ['query', hkcuClsidKey, '/ve'], { windowsHide: true });
  assert.match(regOut, /TeleVault E2E Test/);

  await shellSocket.start();
  const targetFile = path.join(root, 'hello.txt');
  const stateResp = await sendNdjson(pipeName, { id: 'e2e-1', op: 'getState', path: targetFile });
  assert.equal(stateResp.ok, true);
  assert.equal(stateResp.status, 'synced');
  assert.equal(stateResp.inSync, true);

  const cmdResp = await sendNdjson(pipeName, { id: 'e2e-2', op: 'invokeCommand', command: 'pin', path: targetFile });
  assert.equal(cmdResp.ok, true);
  assert.deepEqual(invokedCommands, [['pin', 'hello.txt']]);

  await shellSocket.stop();
  await navHelper.unregister(clsid);
  await assert.rejects(
    execFileAsync('reg.exe', ['query', hkcuClsidKey], { windowsHide: true }),
  );

  await manager.sendCommand({ action: 'removeSyncRoot', path: root });
  const afterRemove = await manager.sendCommand({ action: 'querySyncRootRegistration', path: root });
  assert.equal(afterRemove.registered, false);
  await manager.shutdown();
});
