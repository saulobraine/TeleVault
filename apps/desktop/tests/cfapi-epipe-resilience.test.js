'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { CfApiManager } = require('../src/cfapi');
const {
  resolveIconPath,
  resolveShellExtDllPath,
  resolveSyncJournalPath,
} = require('../src/main/cfapi-runtime');

function createFakeSidecar() {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.writeCalls = [];
  stdin.write = (chunk, cb) => {
    stdin.writeCalls.push(chunk);
    if (typeof cb === 'function') cb(null);
    return true;
  };
  proc.stdin = stdin;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

function createManager(logs = []) {
  return new CfApiManager({
    syncRootPath: 'C:\\Users\\Test\\TeleVault',
    driveServer: { port: 0, token: '' },
    telegramStorage: {},
    indexStore: { list: () => [], allNodes: () => [] },
    log: (...args) => logs.push(args.map(String).join(' ')),
  });
}

test('CfApiManager trata EPIPE em stdin sem uncaughtException e rejeita pendencias imediatamente', async () => {
  const logs = [];
  const manager = createManager(logs);
  const proc = createFakeSidecar();
  manager.attachSidecarListeners(proc);

  const cmdPromise = manager.sendCommand({ action: 'ping' });
  proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

  await assert.rejects(cmdPromise, /EPIPE|Sidecar/i);
  assert.equal(manager.pendingRequests.size, 0);
  assert.ok(logs.some((line) => /EPIPE/i.test(line)));
});

test('CfApiManager rejeita pendingRequests imediatamente quando sidecar emite exit sem esperar 30s', async () => {
  const manager = createManager();
  const proc = createFakeSidecar();
  manager.attachSidecarListeners(proc);

  const startedAt = Date.now();
  const cmdPromise = manager.sendCommand({ action: 'registerSyncRoot' });
  proc.exitCode = 1;
  proc.emit('exit', 1, null);

  await assert.rejects(cmdPromise, /exited|Sidecar/i);
  assert.ok(Date.now() - startedAt < 1000, 'Rejeicao deve ser imediata, nao aguardar timeout de 30s');
});

test('CfApiManager.sendCommand rejeita com seguranca se stdin.write falhar com EPIPE no callback ou throw', async () => {
  const manager = createManager();
  const proc = createFakeSidecar();
  proc.stdin.write = (_chunk, cb) => {
    if (typeof cb === 'function') cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    return false;
  };
  manager.attachSidecarListeners(proc);

  await assert.rejects(() => manager.sendCommand({ action: 'ping' }), /EPIPE|Sidecar/i);

  proc.stdin.destroyed = true;
  await assert.rejects(() => manager.sendCommand({ action: 'ping' }), /not connected/i);
});

test('CfApiManager encaminha stderr do sidecar para config.log com prefixo [cfapi-stderr]', () => {
  const logs = [];
  const manager = createManager(logs);
  const proc = createFakeSidecar();
  manager.attachSidecarListeners(proc);

  proc.stderr.emit('data', Buffer.from('fatal: sync root failed\n'));
  assert.ok(logs.some((line) => line.includes('[cfapi-stderr]') && line.includes('fatal: sync root failed')));
});

test('resolveIconPath e resolveShellExtDllPath preferem resources/assets e resources/vendor com fallback dev', () => {
  const resourcesPath = 'C:\\Program Files\\TeleVault\\resources';
  const expectedIcon = path.join(resourcesPath, 'assets', 'icon.ico');
  const expectedDll = path.join(resourcesPath, 'vendor', 'televault-shellext', 'bin', 'televault_shellext.dll');

  const icon = resolveIconPath({
    resourcesPath,
    existsSync: (p) => p === expectedIcon,
  });
  const dll = resolveShellExtDllPath({
    resourcesPath,
    existsSync: (p) => p === expectedDll,
  });

  assert.equal(icon, expectedIcon);
  assert.equal(dll, expectedDll);
});

test('resolveSyncJournalPath coloca cfapi-sync-journal.db em dataDir fora da SyncRoot', () => {
  const syncRootPath = 'C:\\Users\\Baggute\\TeleVault';
  const dataDir = 'C:\\Users\\Baggute\\AppData\\Roaming\\TeleVault\\dados';

  const journalPath = resolveSyncJournalPath(dataDir, syncRootPath);
  assert.equal(journalPath, path.join(dataDir, 'cfapi-sync-journal.db'));
  assert.equal(journalPath.startsWith(syncRootPath), false);
});

test('sidecar Rust usa windows_subsystem = "windows" e spawn/execFile usam windowsHide: true', () => {
  const desktopRoot = path.join(__dirname, '..');
  const mainRs = fs.readFileSync(path.join(desktopRoot, 'vendor', 'televault-cfapi', 'src', 'main.rs'), 'utf8');
  const cfapiTs = fs.readFileSync(path.join(desktopRoot, 'src', 'cfapi.ts'), 'utf8');
  const navPaneTs = fs.readFileSync(path.join(desktopRoot, 'src', 'cfapi', 'navigation-pane.ts'), 'utf8');

  assert.match(mainRs, /#!\[cfg_attr\(not\(test\),\s*windows_subsystem\s*=\s*"windows"\)\]/);
  assert.match(cfapiTs, /spawn\([^)]*windowsHide:\s*true/);
  assert.match(navPaneTs, /execFileAsync\([^)]*windowsHide:\s*true/);
});
