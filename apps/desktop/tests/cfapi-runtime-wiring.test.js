'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSidecarPlaceholderOps,
  createSidecarUsnSource,
  scanDiskEntries,
  createFolderStatusCallbacks,
  collectEvictableEntries,
  registerExplorerIntegration,
  registerShellExtensionIfPresent,
} = require('../src/main/cfapi-runtime');
const { NavigationPaneHelper } = require('../src/cfapi/navigation-pane');
const { ShellExtRegistrar } = require('../src/cfapi/shell-ext-registrar');
const { SyncRootWatcher } = require('../src/cfapi/watcher');
const { SuppressedPaths } = require('../src/cfapi/reconciler');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');
const { runBootDiscovery } = require('../src/cfapi/discovery');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-wiring-'));
}

test('createSidecarPlaceholderOps sends action names and from/to for rename', async () => {
  const dir = makeTempDir();
  const sent = [];
  const ops = createSidecarPlaceholderOps(dir, async (cmd) => {
    sent.push(cmd);
    return {};
  });

  await ops.createPlaceholder('a.txt', { path: 'a.txt', type: 'file', id: '1', size: 10, mtimeMs: 100 });
  await ops.updatePlaceholder('a.txt', { entry: { path: 'a.txt', type: 'file', id: '1', size: 20, mtimeMs: 200 }, dehydrate: true });
  await ops.renamePlaceholder('a.txt', 'b.txt');
  await ops.deletePlaceholder('b.txt');

  assert.equal(sent[0].action, 'createPlaceholder');
  assert.equal(sent[1].action, 'updatePlaceholder');
  assert.deepEqual(sent[2], { action: 'renamePlaceholder', from: 'a.txt', to: 'b.txt' });
  assert.deepEqual(sent[3], { action: 'deletePlaceholder', path: 'b.txt' });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('SyncRootWatcher suppresses events for paths in SuppressedPaths', async () => {
  const dir = makeTempDir();
  const suppressed = new SuppressedPaths(5000);
  suppressed.suppress('echo.txt');

  const events = [];
  const watcher = new SyncRootWatcher({
    syncRootPath: dir,
    debounceMs: 20,
    suppressed,
    onEvent: (evt) => events.push(evt),
  });
  watcher.start();

  fs.writeFileSync(path.join(dir, 'echo.txt'), 'ignored');
  await new Promise((r) => setTimeout(r, 80));
  watcher.stop();

  assert.equal(events.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createSidecarUsnSource and scanDiskEntries feed runBootDiscovery', async () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'doc.txt'), 'hello');

  const sent = [];
  const send = async (cmd) => {
    sent.push(cmd);
    if (cmd.action === 'queryUsnJournal') return { journalId: 'j-1', nextUsn: 10 };
    if (cmd.action === 'readUsnChanges') {
      assert.equal(cmd.startUsn, 5);
      assert.equal(cmd.sinceUsn, undefined);
      return { wrapped: false, nextUsn: 12, changes: [{ usn: 11, path: 'doc.txt', reasonFlags: 0x00000001 }] };
    }
    if (cmd.action === 'getPlaceholderInfo') return { fileId: 'loc-1', pinState: 'pinned', hydrated: true };
    return {};
  };

  const usnSource = createSidecarUsnSource(dir, send);
  const diskEntries = await scanDiskEntries(dir, send);
  assert.equal(diskEntries.length, 1);
  assert.equal(diskEntries[0].localFileId, 'loc-1');
  assert.equal(diskEntries[0].pinState, 'pinned');

  const journal = new SyncJournalStore(path.join(dir, '.sync_journal.db'));
  journal.setJournalMeta('j-1', 5);

  const edits = [];
  await runBootDiscovery({
    journal,
    remoteEntries: [],
    diskEntries,
    usnSource,
    onLocalCreate: async () => {},
    onLocalEdit: async (p) => { edits.push(p); },
    onLocalRename: async () => {},
    onLocalDelete: async () => {},
    onPinChange: async () => {},
  });

  assert.deepEqual(edits, ['doc.txt']);
  assert.equal(journal.lastUsn, 12);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('createFolderStatusCallbacks sends setInSyncState (1/2) and notifyShellItem with isDir', async () => {
  const sent = [];
  const cbs = createFolderStatusCallbacks(async (cmd) => {
    sent.push(cmd);
    return {};
  });

  await cbs.setInSyncState('docs', true);
  await cbs.setInSyncState('docs', false);
  await cbs.notifyShellItem('docs');

  assert.deepEqual(sent[0], { action: 'setInSyncState', path: 'docs', state: 1 });
  assert.deepEqual(sent[1], { action: 'setInSyncState', path: 'docs', state: 2 });
  assert.deepEqual(sent[2], { action: 'notifyShellItem', path: 'docs', isDir: true });
});

test('collectEvictableEntries queries getDiskAllocationStats and merges journal pinState/inSync', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, '.sync_journal.db'));
  journal.upsert({
    path: 'a.bin',
    type: 'file',
    remoteFileId: 'r1',
    size: 100,
    remoteMtimeMs: 10,
    localFileId: 'l1',
    lastUsn: 1,
    localMtimeMs: 10,
    pinState: 'pinned',
    hydrated: true,
    inSync: false,
    lastError: null,
    conflictOrigin: null,
  });

  const sent = [];
  const entries = await collectEvictableEntries(dir, journal, async (cmd) => {
    sent.push(cmd);
    return {
      totalAllocatedBytes: 12288,
      hydratedFiles: [
        { path: 'a.bin', allocatedBytes: 4096, lastAccessMs: 999, pinState: 'pinned', inSync: false },
        { path: 'b.bin', allocatedBytes: 8192, lastAccessMs: 500 },
      ],
    };
  });

  assert.deepEqual(sent[0], { action: 'getDiskAllocationStats', path: dir });
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    path: 'a.bin',
    size: 4096,
    hydrated: true,
    inSync: false,
    pinState: 'pinned',
    lastAccessMs: 999,
  });
  assert.deepEqual(entries[1], {
    path: 'b.bin',
    size: 8192,
    hydrated: true,
    inSync: true,
    pinState: 'unspecified',
    lastAccessMs: 500,
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('registerExplorerIntegration calls ensureRootDesktopIni and NavigationPaneHelper without throwing', async () => {
  const sent = [];
  const regCalls = [];
  const fakeNav = new NavigationPaneHelper({
    setString: async (k, n, v) => { regCalls.push(['str', k, n, v]); },
    setDword: async (k, n, v) => { regCalls.push(['dword', k, n, v]); },
    deleteTree: async () => {},
  });

  await registerExplorerIntegration({
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    iconPath: 'C:\\Program Files\\TeleVault\\icon.ico',
    send: async (cmd) => { sent.push(cmd); return {}; },
    navPane: fakeNav,
    log: () => {},
  });

  assert.equal(sent[0].action, 'ensureRootDesktopIni');
  assert.equal(sent[0].iconPath, 'C:\\Program Files\\TeleVault\\icon.ico');
  assert.ok(regCalls.length > 0);
});

test('registerExplorerIntegration calls ensureRootDesktopIni with path (not syncRootPath) and NavigationPaneHelper', async () => {
  const sent = [];
  const regCalls = [];
  const fakeNav = new NavigationPaneHelper({
    setString: async (k, n, v) => { regCalls.push(['str', k, n, v]); },
    setDword: async (k, n, v) => { regCalls.push(['dword', k, n, v]); },
    deleteTree: async () => {},
  });

  await registerExplorerIntegration({
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    iconPath: 'C:\\Program Files\\TeleVault\\icon.ico',
    send: async (cmd) => { sent.push(cmd); return {}; },
    navPane: fakeNav,
    log: () => {},
  });

  assert.equal(sent[0].action, 'ensureRootDesktopIni');
  assert.equal(sent[0].path, 'C:\\Users\\admin\\TeleVault');
  assert.equal(sent[0].syncRootPath, undefined);
  assert.equal(sent[0].iconPath, 'C:\\Program Files\\TeleVault\\icon.ico');
  assert.ok(regCalls.length > 0);
});

test('registerShellExtensionIfPresent skips when DLL is missing and registers when present', async () => {
  const regCalls = [];
  const fakeRegistrar = new ShellExtRegistrar({
    setString: async (k, n, v) => { regCalls.push([k, n, v]); },
    setDword: async () => {},
    deleteTree: async () => {},
  });

  const skipped = await registerShellExtensionIfPresent({
    dllPath: 'C:\\missing\\televault_shellext.dll',
    syncRootId: 'TeleVault!default',
    registrar: fakeRegistrar,
    existsSync: () => false,
  });
  assert.equal(skipped, false);
  assert.equal(regCalls.length, 0);

  const registered = await registerShellExtensionIfPresent({
    dllPath: 'C:\\present\\televault_shellext.dll',
    syncRootId: 'TeleVault!default',
    registrar: fakeRegistrar,
    existsSync: () => true,
  });
  assert.equal(registered, true);
  assert.ok(regCalls.length > 0);
});
