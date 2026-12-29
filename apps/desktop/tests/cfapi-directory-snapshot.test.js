'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { buildDirectorySnapshotFromIndex } = require('../src/cfapi/protocol');
const { CfApiManager, FETCH_RPC_DEADLINE_MS } = require('../src/cfapi');

function makeIndexStore(initialRev = 1) {
  let rev = initialRev;
  const tree = new Map([
    ['/', [
      { path: '/Docs', type: 'dir', mtime: 1000, ctime: 900 },
      { path: '/readme.txt', type: 'file', size: 12, mtime: 1000, ctime: 900, parts: [{ msgId: 1, size: 12 }] },
    ]],
    ['/Docs', [
      { path: '/Docs/2026', type: 'dir', mtime: 2000, ctime: 1900 },
      { path: '/Docs/notes.txt', type: 'file', size: 42, mtime: 2000, ctime: 1900, parts: [{ msgId: 2, size: 42 }] },
    ]],
    ['/Docs/2026', [
      { path: '/Docs/2026/report.pdf', type: 'file', size: 2048, mtime: 3000, ctime: 2900, parts: [{ msgId: 3, size: 2048 }] },
    ]],
  ]);
  return {
    list: (dir) => tree.get(dir) || [],
    revision: () => rev,
    bumpRevision: (next) => { rev = next; },
    addRootFile: (name, size) => {
      tree.get('/').push({ path: '/' + name, type: 'file', size, mtime: 4000, ctime: 4000, parts: [{ msgId: 99, size }] });
      rev++;
    },
  };
}

function makeFakeSidecar() {
  const sent = [];
  const proc = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.stdin = {
    writable: true,
    destroyed: false,
    write(chunk, cb) {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue;
        sent.push(JSON.parse(line));
      }
      if (typeof cb === 'function') cb(null);
      return true;
    },
  };
  return { proc, sent };
}

test('buildDirectorySnapshotFromIndex maps root to "" and nested folders without outer slashes', () => {
  const store = makeIndexStore(7);
  const snapshot = buildDirectorySnapshotFromIndex(store);
  assert.equal(snapshot.directoryCount, 3);
  assert.equal(snapshot.entryCount, 5);
  assert.deepEqual(Object.keys(snapshot.directories).sort(), ['', 'Docs', 'Docs/2026']);
  assert.equal(snapshot.directories[''][0].name, 'Docs');
  assert.equal(snapshot.directories[''][0].isDir, true);
  assert.equal(snapshot.directories['Docs/2026'][0].name, 'report.pdf');
  assert.equal(snapshot.directories['Docs/2026'][0].size, 2048);
});

test('FETCH_RPC_DEADLINE_MS stays just below the 15s sidecar fallback watchdog', () => {
  assert.equal(FETCH_RPC_DEADLINE_MS, 14_500);
});

test('CfApiManager.pushDirectorySnapshot sends updateDirectoryIndex and skips stale/same revision', async () => {
  const store = makeIndexStore(5);
  const { proc, sent } = makeFakeSidecar();
  const commands = [];
  const manager = new CfApiManager({
    syncRootPath: 'C:\\SyncRoot',
    driveServer: { port: 1234, token: 'tok' },
    telegramStorage: {},
    indexStore: store,
    log: () => {},
  });
  manager.sidecar = proc;
  manager.sendCommand = async (cmd) => {
    commands.push(cmd);
    return { accepted: true };
  };

  assert.equal(await manager.pushDirectorySnapshot(), true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].action, 'updateDirectoryIndex');
  assert.equal(commands[0].revision, 5);
  assert.equal(commands[0].replace, true);
  assert.equal(commands[0].directories[''].length, 2);

  // Same revision should be skipped.
  assert.equal(await manager.pushDirectorySnapshot(), false);
  assert.equal(commands.length, 1);

  // Higher revision with dirty dir pushes incrementally.
  store.bumpRevision(6);
  manager.markSnapshotDirDirty('Docs');
  assert.equal(await manager.pushDirectorySnapshot(), true);
  assert.equal(commands.length, 2);
  assert.equal(commands[1].revision, 6);
  assert.equal(commands[1].replace, false);
  assert.equal(sent.length, 0);
});

test('CfApiManager.scheduleDirectorySnapshotSync coalesces bursts and stays Object.create-compatible', async () => {
  const store = makeIndexStore(1);
  const { proc, sent } = makeFakeSidecar();
  const commands = [];
  const manager = Object.create(CfApiManager.prototype);
  manager.config = {
    syncRootPath: 'C:\\SyncRoot',
    driveServer: { port: 1234, token: 'tok' },
    telegramStorage: {},
    indexStore: store,
    log: () => {},
  };
  manager.sidecar = proc;
  manager.sendCommand = async (cmd) => {
    commands.push(cmd);
    return { accepted: true };
  };

  // Burst of 5 calls with short debounce coalesces into 1 push.
  for (let i = 0; i < 5; i++) {
    store.bumpRevision(10 + i);
    manager.scheduleDirectorySnapshotSync(30);
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(commands.length, 1);
  assert.equal(commands[0].action, 'updateDirectoryIndex');
  assert.equal(commands[0].revision, 14);

  // Fallback RPC handler still works on Object.create fixture.
  manager.handleFetchPlaceholdersRpc({ reqId: 77, rpc: 'fetchPlaceholders', dir: 'Docs', pattern: '*.txt' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].rpcReply, 77);
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].entries.length, 1);
  assert.equal(sent[0].entries[0].name, 'notes.txt');
});

test('after initial full snapshot, mutating sidecar events send incremental replace:false patch for dirty dirs only', async () => {
  const store = makeIndexStore(10);
  const { proc } = makeFakeSidecar();
  const commands = [];
  const manager = new CfApiManager({
    syncRootPath: 'C:\\SyncRoot',
    driveServer: { port: 1234, token: 'tok' },
    telegramStorage: {},
    indexStore: store,
    log: () => {},
  });
  manager.sidecar = proc;
  manager.sendCommand = async (cmd) => {
    commands.push(cmd);
    return { accepted: true };
  };

  assert.equal(await manager.pushDirectorySnapshot(), true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].replace, true);
  assert.deepEqual(Object.keys(commands[0].directories).sort(), ['', 'Docs', 'Docs/2026']);

  // Mutate a single file in root via sidecar event.
  store.addRootFile('new-song.mp3', 12345);
  manager.dispatchSidecarEvent({ event: 'fileClosed', path: 'new-song.mp3', modified: true });
  await new Promise((r) => setTimeout(r, 320));

  assert.equal(commands.length, 2);
  assert.equal(commands[1].action, 'updateDirectoryIndex');
  assert.equal(commands[1].replace, false);
  assert.equal(commands[1].revision, 11);
  assert.deepEqual(Object.keys(commands[1].directories), ['']);
  assert.ok(commands[1].directories[''].some((e) => e.name === 'new-song.mp3'));
});

test('CfApiSyncBridge._pathSeq stays bounded under distinct-path burst', async () => {
  const { CfApiSyncBridge, PATH_SEQ_MAX_ENTRIES } = require('../src/cfapi/sync-bridge');
  const { SyncStateTracker } = require('../src/cfapi/sync-state');
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\SyncRoot',
    fs: { exists: () => false, stat: () => { throw new Error('missing'); } },
    tracker: new SyncStateTracker(),
    uploads: {
      uploadFile: async () => ({ fileId: 'f', encSize: 1, size: 1 }),
      deleteFile: async () => {},
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'f', encSize: 1, size: 1 }),
    },
    placeholders: { setInSyncState: async () => {} },
    toCfInSyncState: () => 1,
    log: () => {},
  });

  const total = PATH_SEQ_MAX_ENTRIES + 50;
  for (let i = 0; i < total; i++) {
    await bridge.handle({ kind: 'delete', path: `C:\\SyncRoot\\file-${i}.mp3`, isPlaceholder: false, at: i });
  }
  assert.ok(
    bridge._pathSeq.size <= PATH_SEQ_MAX_ENTRIES,
    `expected _pathSeq.size <= ${PATH_SEQ_MAX_ENTRIES}, got ${bridge._pathSeq.size}`,
  );
});

test('startMemoryTelemetryLogger emits [mem] line and clears cleanly on stop', async () => {
  const { startMemoryTelemetryLogger } = require('../src/engine/engine-wiring');
  const lines = [];
  const stop = startMemoryTelemetryLogger((line) => lines.push(line), 20);
  await new Promise((r) => setTimeout(r, 45));
  stop();
  const countAfterStop = lines.length;
  assert.ok(countAfterStop >= 1);
  assert.match(lines[0], /\[mem\] rss=[\d.]+MB heapUsed=[\d.]+MB external=[\d.]+MB arrayBuffers=[\d.]+MB/);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(lines.length, countAfterStop);
});
