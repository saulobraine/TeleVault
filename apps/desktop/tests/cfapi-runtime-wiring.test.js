'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CfApiRuntime,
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
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { runBootDiscovery } = require('../src/cfapi/discovery');
const { runBackgroundBootDiscovery, getSidecarCacheStats } = require('../src/main/cfapi-helpers');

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
    if (cmd.action === 'getPlaceholderInfo') return { exists: true, isPlaceholder: false, fileId: 'loc-1', pinState: 'pinned', hydrated: true };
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

test('runBackgroundBootDiscovery fail-closes stale USN create/edit but uploads an existing ordinary local file', async (t) => {
  const staleRoot = makeTempDir();
  const staleJournal = new SyncJournalStore(path.join(staleRoot, 'journal.json'));
  staleJournal.setJournalMeta('journal-stale', 5);
  const staleEvents = [];
  const staleCommands = [];
  const staleSend = async (cmd) => {
    staleCommands.push(cmd);
    if (cmd.action === 'queryUsnJournal') return { journalId: 'journal-stale', nextUsn: 10 };
    if (cmd.action === 'readUsnChanges') return {
      wrapped: false,
      nextUsn: 12,
      changes: [
        { usn: 11, path: 'vanished.txt', reason: 'create' },
        { usn: 12, path: 'vanished-edit.txt', reason: 'edit' },
      ],
    };
    if (cmd.action === 'getPlaceholderInfo') return { exists: false, isPlaceholder: false, hydrated: false };
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [] };
    return {};
  };
  await runBackgroundBootDiscovery({
    syncRootPath: staleRoot,
    indexStore: { allNodes: () => [] },
    journal: staleJournal,
    send: staleSend,
    cacheEvictor: { async evictIfNeeded() { return []; } },
    folderStatus: null,
    forwardEvent: async (event) => staleEvents.push(event),
    log: () => {},
  });
  assert.deepEqual(staleEvents, [], 'USN entries whose paths vanished must not enter create/edit lifecycle');
  assert.equal(staleCommands.filter((cmd) => cmd.action === 'getPlaceholderInfo').length, 2);
  fs.rmSync(staleRoot, { recursive: true, force: true });

  const localRoot = makeTempDir();
  t.after(() => fs.rmSync(localRoot, { recursive: true, force: true }));
  const localPath = path.join(localRoot, 'local.txt');
  fs.writeFileSync(localPath, 'ordinary local payload');
  const localJournal = new SyncJournalStore(path.join(localRoot, 'journal.json'));
  localJournal.setJournalMeta('journal-local', 5);
  const uploaded = [];
  const stateCalls = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: localRoot,
    fs: { exists: fs.existsSync, stat: fs.statSync },
    uploads: {
      async uploadFile(filePath) { uploaded.push(filePath.replace(/\\/g, '/')); return { fileId: 'id', encSize: 1, size: 22 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'copy', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState(filePath, state) { stateCalls.push([filePath, state]); throw new Error('ordinary file has no CFAPI handle'); } },
    log: () => {},
  });
  lifecycle.start();
  t.after(() => lifecycle.stop());
  const localSend = async (cmd) => {
    if (cmd.action === 'queryUsnJournal') return { journalId: 'journal-local', nextUsn: 10 };
    if (cmd.action === 'readUsnChanges') return { wrapped: false, nextUsn: 11, changes: [{ usn: 11, path: 'local.txt', reason: 'create' }] };
    if (cmd.action === 'getPlaceholderInfo') return { exists: true, isPlaceholder: false, hydrated: true };
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [] };
    return {};
  };
  await runBackgroundBootDiscovery({
    syncRootPath: localRoot,
    indexStore: { allNodes: () => [] },
    journal: localJournal,
    send: localSend,
    cacheEvictor: { async evictIfNeeded() { return []; } },
    folderStatus: null,
    forwardEvent: (event) => lifecycle.handleSidecarEvent(event),
    log: () => {},
  });
  assert.deepEqual(uploaded, [localPath.replace(/\\/g, '/')], 'confirmed ordinary local file reaches lifecycle upload');
  assert.deepEqual(stateCalls, [], 'ordinary file upload never calls CfSetInSyncState');
});

test('runtime watcher probe treats stale exists:false as unknown then uploads after exists:true ordinary file', async (t) => {
  const root = makeTempDir().replace(/\\/g, '/');
  const target = path.join(root, 'new-local.txt');
  fs.writeFileSync(target, 'local fixture');
  let existsInSidecar = false;
  let probes = 0;
  const runtime = Object.create(CfApiRuntime.prototype);
  runtime._running = true;
  runtime._cfg = { syncRootPath: root };
  runtime._manager = {
    async sendCommand(cmd) {
      assert.equal(cmd.action, 'getPlaceholderInfo');
      assert.equal(cmd.path, 'new-local.txt');
      probes++;
      return { exists: existsInSidecar, isPlaceholder: false, isDir: false, hydrated: existsInSidecar };
    },
  };
  const uploads = [];
  const stateWrites = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    fs: { exists: fs.existsSync, stat: fs.statSync },
    uploads: {
      async uploadFile(filePath) { uploads.push(filePath.replace(/\\/g, '/')); return { fileId: 'local-id', encSize: 1, size: 13 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'copy-id', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState(filePath, state) { stateWrites.push([filePath, state]); } },
    log: () => {},
  });
  lifecycle._running = true; // Drive only the public periodic dispatch contract; no real fs.watch/CFAPI.
  const callbacks = new Map();
  const events = [];
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    recursive: true,
    debounceMs: 2,
    placeholderRetryMs: 10,
    isPlaceholder: (absPath) => runtime.isPlaceholder(path.relative(root, absPath).replace(/\\/g, '/')),
    onEvent: (event) => { events.push(event); return lifecycle.handlePeriodicEvent(event); },
    fsOps: {
      watch(dir, _opts, cb) {
        callbacks.set(dir.replace(/\\/g, '/'), cb);
        return { close() { callbacks.delete(dir.replace(/\\/g, '/')); } };
      },
      readdirSync: fs.readdirSync.bind(fs),
      statSync: fs.statSync.bind(fs),
      readdir: fs.promises.readdir.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      lstat: fs.promises.lstat.bind(fs.promises),
    },
  });
  t.after(async () => {
    watcher.stop();
    await lifecycle.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  watcher.start();
  callbacks.get(root)('rename', 'new-local.txt');
  // Poll for the probe instead of a fixed 30ms: debounce + fs work can exceed the
  // budget when the suite runs other files in parallel.
  {
    const probeDeadline = Date.now() + 2000;
    while (probes === 0 && Date.now() < probeDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(probes >= 1, true);
  assert.deepEqual(events, [], 'exists:false must remain unknown and only schedule a retry');
  assert.deepEqual(uploads, []);
  assert.deepEqual(stateWrites, []);

  existsInSidecar = true;
  const deadline = Date.now() + 1000;
  while (uploads.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(uploads, [target.replace(/\\/g, '/')], 'confirmed exists:true/isPlaceholder:false reaches lifecycle upload');
  assert.equal(events[0].isPlaceholder, false);
  assert.deepEqual(stateWrites, [], 'ordinary local file must not call CfSetInSyncState');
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

test('cache stats identify partial sidecar inventories caused by skipped reparse points', async () => {
  const partial = await getSidecarCacheStats('C:/SyncRoot', 10, async () => ({
    totalAllocatedBytes: 4096,
    hydratedFiles: [{ path: 'visible.bin', allocatedBytes: 4096, lastAccessMs: 1, pinState: 'inherit', inSync: true }],
    skippedCount: 2,
  }));
  assert.equal(partial.skippedCount, 2);
  assert.equal(partial.statsComplete, false);
  assert.equal(partial.hydratedCount, 1);

  const complete = await getSidecarCacheStats('C:/SyncRoot', 10, async () => ({
    totalAllocatedBytes: 4096,
    hydratedFiles: [],
    skippedCount: 0,
  }));
  assert.equal(complete.skippedCount, 0);
  assert.equal(complete.statsComplete, true);

  const unavailable = await getSidecarCacheStats('C:/SyncRoot', 10, null);
  assert.equal(unavailable.statsComplete, false);

  const malformed = await getSidecarCacheStats('C:/SyncRoot', 10, async () => ({}));
  assert.equal(malformed.statsComplete, false, 'an incomplete sidecar response is not a complete inventory');

  for (const invalid of [
    { totalAllocatedBytes: 4096, hydratedFiles: [] },
    { totalAllocatedBytes: 4096, hydratedFiles: [], skippedCount: '0' },
    { totalAllocatedBytes: 4096, hydratedFiles: [], skippedCount: -1 },
    { totalAllocatedBytes: '4096', hydratedFiles: [], skippedCount: 0 },
    { totalAllocatedBytes: null, hydratedFiles: [], skippedCount: 0 },
  ]) {
    const stats = await getSidecarCacheStats('C:/SyncRoot', 10, async () => invalid);
    assert.equal(stats.statsComplete, false, `malformed inventory must fail closed: ${JSON.stringify(invalid)}`);
  }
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


test('collectEvictableEntries mapeia pinState inherit do sidecar para unspecified (evictor nunca tinha candidatos)', async () => {
  const dir = makeTempDir();
  const journal = new SyncJournalStore(path.join(dir, '.sync_journal.db'));

  const entries = await collectEvictableEntries(dir, journal, async () => ({
    totalAllocatedBytes: 12288,
    hydratedFiles: [
      // Real sidecar shape: pin_state_label ends in "inherit" for
      // CF_PIN_STATE_UNSPECIFIED; it never sends the TS label 'unspecified'.
      { path: 'a.bin', allocatedBytes: 4096, lastAccessMs: 999, pinState: 'inherit', inSync: true },
      { path: 'b.bin', allocatedBytes: 8192, lastAccessMs: 500, pinState: 'bogus-label', inSync: true },
    ],
  }));

  assert.equal(entries[0].pinState, 'unspecified', 'inherit must become evictable');
  assert.equal(entries[1].pinState, 'pinned', 'an unrecognized label fails closed: never dehydrate');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('boot discovery marca arquivo desidratado como online-only no folderStatus (icone)', async () => {
  const root = makeTempDir();
  const journal = new SyncJournalStore(path.join(root, 'journal.json'));
  const states = [];
  const send = async (cmd) => {
    if (cmd.action === 'queryUsnJournal') return { journalId: 'journal-icon', nextUsn: 10 };
    if (cmd.action === 'readUsnChanges') return { wrapped: false, nextUsn: 10, changes: [] };
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [{ path: 'Photos/old.bin', allocatedBytes: 4096, lastAccessMs: 1, pinState: 'inherit', inSync: true }] };
    return {};
  };
  await runBackgroundBootDiscovery({
    syncRootPath: root,
    indexStore: { allNodes: () => [] },
    journal,
    send,
    cacheEvictor: { async evictIfNeeded() { return ['Photos/old.bin']; } },
    folderStatus: {
      setFileState: (relPath, state) => states.push([relPath, state]),
      removeFile: () => {},
    },
    forwardEvent: async () => {},
    log: () => {},
  });
  assert.deepEqual(states.filter(([, state]) => state === 'online-only'), [['Photos/old.bin', 'online-only']]);

  fs.rmSync(root, { recursive: true, force: true });
});

test('registerExplorerIntegration chama ensureRootDesktopIni e remove CLSID legado sem duplicar NavigationPane', async () => {
  const sent = [];
  const regCalls = [];
  const deleteCalls = [];
  const fakeNav = new NavigationPaneHelper({
    setString: async (k, n, v) => { regCalls.push(['str', k, n, v]); },
    setDword: async (k, n, v) => { regCalls.push(['dword', k, n, v]); },
    deleteTree: async (k) => { deleteCalls.push(k); },
  });

  await registerExplorerIntegration({
    syncRootPath: 'C:\\Users\\testuser\\TeleVault',
    iconPath: 'C:\\Program Files\\TeleVault\\icon.ico',
    send: async (cmd) => { sent.push(cmd); return {}; },
    navPane: fakeNav,
    log: () => {},
  });

  assert.equal(sent[0].action, 'ensureRootDesktopIni');
  assert.equal(sent[0].path, 'C:\\Users\\testuser\\TeleVault');
  assert.equal(sent[0].syncRootPath, undefined);
  assert.equal(sent[0].iconPath, 'C:\\Program Files\\TeleVault\\icon.ico');
  assert.equal(regCalls.length, 0, 'Nao deve chamar NavigationPaneHelper.register para nao duplicar com WinRT');
  assert.equal(deleteCalls.length, 3);
  assert.ok(deleteCalls.some((k) => k.includes('Desktop\\NameSpace\\')));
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

test('registerShellExtensionIfPresent repassa enableOverlays ao registrar (runtime liga overlays)', async () => {
  const calls = [];
  const registrar = { register: async (opts) => { calls.push(opts); } };
  const ok = await registerShellExtensionIfPresent({
    dllPath: 'C:\\present\\televault_shellext.dll',
    enableOverlays: true,
    registrar,
    existsSync: () => true,
  });
  assert.equal(ok, true);
  assert.equal(calls[0].enableOverlays, true);
});

test('runtime CfApi liga enableOverlays ao registrar a shell extension no boot', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/cfapi-runtime.ts'), 'utf8');
  assert.match(source, /registerShellExtensionIfPresent\(\{[\s\S]*?enableOverlays:\s*true/);
});

test('registerSyncRoot envia CLSIDs de thumbnail/customState ao sidecar (dono das chaves SyncRootManager)', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/cfapi.ts'), 'utf8');
  assert.match(source, /thumbnailProviderClsid:\s*SHELL_EXT_CLSIDS\.thumbnailProvider/);
  assert.match(source, /customStateHandlerClsid:\s*SHELL_EXT_CLSIDS\.customStateProvider/);
});

test('unregisterShellExtension foi removido do CfApiRuntime (sem chamadores)', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/cfapi-runtime.ts'), 'utf8');
  assert.doesNotMatch(source, /unregisterShellExtension/);
});


test('pin em pasta materializa a raiz e chama hidratação recursiva', async () => {
  const temp = makeTempDir();
  const root = path.join(temp, 'sync-root');
  const calls = [];
  const index = { get: (key) => key === '/docs' ? { path: '/docs', type: 'dir', mtime: 100, ctime: 90 } : null };
  const runtime = new CfApiRuntime({ index }, { syncRootPath: root, log: () => {} });
  runtime._manager = {
    sendCommand: async (command) => {
      calls.push(command);
      if (command.action === 'hydrateRecursive') return { hydratedRecursive: true, hydratedCount: 4, skippedCount: 2, errors: [] };
      return { ok: true };
    },
  };
  const states = [];
  runtime._folderStatus = { setFileState: (...args) => states.push(args) };

  const result = await runtime.performFileAction('pin', 'docs');
  fs.rmSync(temp, { recursive: true, force: true });

  assert.deepEqual(calls.map((command) => command.action), ['createPlaceholder', 'hydrateRecursive']);
  assert.deepEqual(result, {
    ok: true, action: 'pin', path: 'docs', itemType: 'dir',
    processedCount: 6, successCount: 4, skippedCount: 2, failedCount: 0, errors: [],
  });
  assert.deepEqual(states, [['docs', 'pinned']]);
});

test('pin parcial em pasta não marca o diretório inteiro como pinned', async () => {
  const temp = makeTempDir();
  const root = path.join(temp, 'sync-root');
  const index = { get: (key) => key === '/docs' ? { path: '/docs', type: 'dir' } : null };
  const runtime = new CfApiRuntime({ index }, { syncRootPath: root, log: () => {} });
  runtime._manager = {
    sendCommand: async (command) => command.action === 'hydrateRecursive'
      ? { hydratedRecursive: true, hydratedCount: 3, skippedCount: 1, errors: ['docs/private.txt: access denied'] }
      : { ok: true },
  };
  const states = [];
  runtime._folderStatus = { setFileState: (...args) => states.push(args) };

  const result = await runtime.performFileAction('pin', 'docs');
  fs.rmSync(temp, { recursive: true, force: true });

  assert.equal(result.ok, false);
  assert.equal(result.successCount, 3);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(states, []);
});

test('dehydrate em pasta materializa o placeholder e chama o comando recursivo', async () => {
  const temp = makeTempDir();
  const root = path.join(temp, 'sync-root');
  const calls = [];
  const index = {
    get: (key) => key === '/docs' ? { path: '/docs', type: 'dir', mtime: 100, ctime: 90 } : null,
  };
  const runtime = new CfApiRuntime({ index }, { syncRootPath: root, log: () => {} });
  runtime._manager = {
    sendCommand: async (command) => {
      calls.push(command);
      if (command.action === 'dehydrateRecursive') {
        return { dehydratedRecursive: true, dehydratedCount: 3, skippedCount: 1, errors: [] };
      }
      return { ok: true };
    },
  };

  const result = await runtime.performFileAction('dehydrate', 'docs');
  fs.rmSync(temp, { recursive: true, force: true });

  assert.deepEqual(calls.map((command) => command.action), ['createPlaceholder', 'dehydrateRecursive']);
  assert.equal(calls[1].path, 'docs');
  assert.deepEqual(result, {
    ok: true,
    action: 'dehydrate',
    path: 'docs',
    dehydratedCount: 3,
    skippedCount: 1,
    errors: [],
  });
});

test('dehydrate em pasta não mascara erros parciais retornados pelo sidecar', async () => {
  const temp = makeTempDir();
  const root = path.join(temp, 'sync-root');
  const index = {
    get: (key) => key === '/docs' ? { path: '/docs', type: 'dir' } : null,
  };
  const runtime = new CfApiRuntime({ index }, { syncRootPath: root, log: () => {} });
  runtime._manager = {
    sendCommand: async (command) => command.action === 'dehydrateRecursive'
      ? { dehydratedRecursive: true, dehydratedCount: 2, skippedCount: 0, errors: ['docs/b.txt: access denied'] }
      : { ok: true },
  };

  const result = await runtime.performFileAction('dehydrate', 'docs');
  fs.rmSync(temp, { recursive: true, force: true });

  assert.equal(result.ok, false);
  assert.equal(result.dehydratedCount, 2);
  assert.deepEqual(result.errors, ['docs/b.txt: access denied']);
});
