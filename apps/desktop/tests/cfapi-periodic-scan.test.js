'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PeriodicLocalScanner } = require('../src/cfapi/periodic-scan');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { toCfInSyncState } = require('../src/cfapi/sync-state');
const { scanDiskEntries } = require('../src/main/cfapi-materialize');
const { walkDiskRawEntries } = require('../src/main/cfapi-disk-scan-worker');
const { runBootDiscovery } = require('../src/cfapi/discovery');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Termination hardening (familia ENOTEMPTY, molde electron-user-data):
// rm recursivo sob carga pode correr contra escrita assentando pos-teste;
// retry nomeado 3x so ENOTEMPTY|EBUSY|EPERM, backoff 50/100ms, erro final propaga.
function rmrfRetry(p) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return; }
    catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      const until = Date.now() + 50 * (attempt + 1);
      while (Date.now() < until) { /* settle spin: hook stays synchronous */ }
    }
  }
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-periodic-missing-')).replace(/\\/g, '/');
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function file(path, overrides = {}) {
  return {
    path,
    type: 'file',
    size: 12,
    mtimeMs: 100,
    localFileId: null,
    pinState: 'unspecified',
    hydrated: true,
    isPlaceholder: false,
    placeholderKnown: true,
    ...overrides,
  };
}

function scanner(overrides = {}) {
  const events = [];
  const options = {
    syncRootPath: 'C:\\SyncRoot',
    scan: async () => [],
    getIndexNode: () => null,
    dispatch: async (event) => { events.push(event); return true; },
    log: () => {},
    ...overrides,
  };
  return { instance: new PeriodicLocalScanner(options), events, options };
}

test('periodic scan: arquivo fora do índice é despachado como create pelo fluxo de lifecycle', async () => {
  const { instance, events } = scanner({
    // CfApiManager returns exists:false/isPlaceholder:false/hydrated:false for a
    // just-created ordinary file that has not become a remote placeholder yet.
    scan: async () => [file('New/nested.txt', { isPlaceholder: false, placeholderKnown: true, hydrated: false })],
  });
  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(events, [{ kind: 'create', path: 'C:/SyncRoot/New/nested.txt', isPlaceholder: false, at: events[0].at }]);
  assert.equal(Number.isFinite(events[0].at), true);
  await instance.stop();
});

test('periodic scan: candidato usa lifecycle/bridge normal e chega ao upload fake', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-periodic-lifecycle-')).replace(/\\/g, '/');
  const target = path.join(root, 'new.txt');
  fs.writeFileSync(target, 'periodic payload');
  const eventAt = fs.statSync(target).mtimeMs + 10;
  const uploads = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    now: () => eventAt,
    fs: {
      exists: fs.existsSync,
      stat: (p) => fs.statSync(p),
    },
    uploads: {
      async uploadFile(p) { uploads.push(p); return { fileId: 'id', encSize: 1, size: 16 }; },
      async deleteFile() {},
      async renameFile() {},
      async conflictCopy() { return { fileId: 'copy', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    isPlaceholder: async () => false,
    watcherFsOps: {
      watch: () => ({ close() {} }),
      readdirSync: fs.readdirSync,
      statSync: fs.statSync,
    },
    log: () => {},
  });
  t.after(async () => { await lifecycle.stop(); rmrfRetry(root); });
  lifecycle.start();
  const { instance } = scanner({
    syncRootPath: root,
    now: () => eventAt,
    scan: async () => [file('new.txt', {
      size: fs.statSync(target).size,
      mtimeMs: fs.statSync(target).mtimeMs,
      isPlaceholder: false,
      placeholderKnown: true,
      hydrated: false,
    })],
    getIndexNode: () => null,
    dispatch: (event) => lifecycle.handlePeriodicEvent(event),
  });

  await instance.runOnce();
  assert.deepEqual(uploads, [target.replace(/\\/g, '/')]);
  await instance.stop();
});

test('disk walk + sidecar metadata finds new root/subfolder files and lifecycle routes creates to upload queue', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-periodic-worker-')).replace(/\\/g, '/');
  fs.mkdirSync(path.join(root, 'FreshFolder', 'Nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'root-new.txt'), 'root payload');
  fs.writeFileSync(path.join(root, 'FreshFolder', 'Nested', 'nested-new.txt'), 'nested payload');
  const uploaded = [];
  const sidecarCommands = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    fs: {
      exists: fs.existsSync,
      stat: (p) => fs.statSync(p),
    },
    uploads: {
      async uploadFile(p) { uploaded.push(p.replace(/\\/g, '/')); return { fileId: 'new-id', encSize: 32, size: 12 }; },
      async deleteFile() {},
      async renameFile() {},
      async conflictCopy() { return { fileId: 'copy-id', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    isPlaceholder: async () => false,
    // This test drives the periodic scanner explicitly; a native fs.watch event
    // would race the synthetic dispatch and exercise the watcher path instead.
    watcherFsOps: {
      watch: () => ({ close() {} }),
      readdirSync: fs.readdirSync,
      statSync: fs.statSync,
    },
    log: () => {},
  });
  t.after(async () => { await lifecycle.stop(); rmrfRetry(root); });
  lifecycle.start();
  const { instance } = scanner({
    syncRootPath: root,
    // Flake CI (familia 77dc8e0): o worker real consulta fsutil por diretorio
    // (hasCloudFilesReparsePoint, timeout 1000ms) e em timeout fail-closa como
    // reparse point, pulando a recursao em FreshFolder -> nested-new.txt some.
    // Aqui o walker real roda na thread atual com fsOps deterministico (sem
    // fsutil), preservando o disco real e as assercoes de descoberta.
    scan: async (signal) => scanDiskEntries(root, async (command) => {
      sidecarCommands.push(command);
      return { exists: true, isPlaceholder: false, isDir: false, hydrated: true };
    }, async (scanRoot, scanSignal) => {
      if (scanSignal?.aborted) throw new Error('Disk scan aborted');
      return walkDiskRawEntries(scanRoot, {
        readdirSync: (dir, opts) => fs.readdirSync(dir, opts),
        statSync: (targetPath) => fs.statSync(targetPath),
        isCloudFilesDir: () => false,
        isReparseDir: (_targetPath, item) => typeof item.isSymbolicLink === 'function' && item.isSymbolicLink(),
      });
    }, signal),
    getIndexNode: () => null,
    dispatch: (event) => lifecycle.handlePeriodicEvent(event),
  });

  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(uploaded.sort(), [
    path.join(root, 'FreshFolder', 'Nested', 'nested-new.txt').replace(/\\/g, '/'),
    path.join(root, 'root-new.txt').replace(/\\/g, '/'),
  ].sort());
  assert.equal(sidecarCommands.every((command) => command.action === 'getPlaceholderInfo'), true);
  await instance.stop();
});

test('file missing after disk worker snapshot is unknown and produces no periodic or boot create', async (t) => {
  const root = tmpRoot();
  t.after(() => rmrfRetry(root));
  const sidecarCommands = [];
  const diskEntries = await scanDiskEntries(root, async (command) => {
    sidecarCommands.push(command);
    return { exists: false, isPlaceholder: false, isDir: false, hydrated: false };
  }, async () => [{ path: 'vanished.txt', type: 'file', size: 25, mtimeMs: 100 }]);
  assert.equal(diskEntries[0].placeholderKnown, false);
  assert.equal(diskEntries[0].isPlaceholder, false);
  const { instance, events } = scanner({ scan: async () => diskEntries });
  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(events, [], 'periodic scan must not dispatch an unconfirmed stale path');
  await instance.stop();

  let bootCreates = 0;
  const journal = new SyncJournalStore(path.join(root, 'journal.json'));
  await runBootDiscovery({
    journal,
    remoteEntries: [],
    diskEntries,
    onLocalCreate: async () => { bootCreates++; },
    onLocalEdit: async () => { throw new Error('vanished file must not be edited'); },
    onLocalRename: async () => { throw new Error('vanished file must not be renamed'); },
    onLocalDelete: async () => {},
    onPinChange: async () => {},
  });
  assert.equal(bootCreates, 0, 'boot discovery must also fail closed');
  assert.equal(sidecarCommands.length, 1);
});

test('periodic scan: arquivo indexado e inalterado vira baseline sem novo evento', async () => {
  const { instance, events } = scanner({
    scan: async () => [file('known.txt')],
    getIndexNode: () => ({ type: 'file', size: 12 }),
  });
  assert.equal(await instance.runOnce(), 'completed');
  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(events, []);
  await instance.stop();
});

test('periodic scan: placeholders e probe desconhecido falham fechados', async () => {
  const { instance, events } = scanner({ scan: async () => [
    file('remote-placeholder.txt', { isPlaceholder: true }),
    file('probe-failed.txt', { placeholderKnown: false }),
    file('offline.txt', { isPlaceholder: true, hydrated: false }),
  ] });
  await instance.runOnce();
  assert.deepEqual(events, []);
  await instance.stop();
});

test('periodic scan: alteração após baseline envia change, e scan falho não altera baseline', async () => {
  let snapshot = [file('known.txt')];
  let fail = false;
  const { instance, events } = scanner({
    scan: async () => {
      if (fail) throw new Error('worker scan failed');
      return snapshot;
    },
    getIndexNode: () => ({ type: 'file', size: 12 }),
  });
  assert.equal(await instance.runOnce(), 'completed'); // seed mtime 100
  fail = true;
  assert.equal(await instance.runOnce(), 'failed'); // must preserve baseline and not advance state
  fail = false;
  snapshot = [file('known.txt', { mtimeMs: 200 })];
  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(events.map((event) => event.kind), ['change']);
  await instance.stop();
});

test('periodic scan: busy lifecycle adia trabalho e execuções simultâneas compartilham um único scan', async () => {
  const gate = deferred();
  let busy = true;
  let scans = 0;
  const { instance, events } = scanner({
    scan: async () => { scans++; await gate.promise; return [file('new.txt')]; },
    isBusy: () => busy,
  });
  assert.equal(await instance.runOnce(), 'busy');
  assert.equal(scans, 0, 'não inicia durante upload/retry');
  busy = false;
  const first = instance.runOnce();
  const second = instance.runOnce();
  assert.equal(scans, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(events.length, 1);
  await instance.stop();
});

test('periodic scan: não inicia enquanto descoberta exclusiva de boot ocupa o runtime', async () => {
  let allow = false;
  const { instance, events } = scanner({
    scan: async () => [file('missed.txt')],
    runExclusiveScan: async (work) => {
      if (!allow) return { acquired: false };
      return { acquired: true, value: await work() };
    },
  });
  assert.equal(await instance.runOnce(), 'busy');
  assert.deepEqual(events, []);
  allow = true;
  assert.equal(await instance.runOnce(), 'completed');
  assert.deepEqual(events.map((event) => event.kind), ['create']);
  await instance.stop();
});

test('periodic scan: primeira execução aguarda intervalo; stop aborta scan sem despachar snapshot parcial', async () => {
  let scans = 0;
  let aborted = false;
  const { instance, events } = scanner({
    intervalMs: 30,
    scan: async (signal) => {
      scans++;
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve([file('partial.txt')]); }, { once: true });
      });
    },
  });
  instance.start();
  await sleep(5);
  assert.equal(scans, 0, 'start não deve disparar scan imediato');
  while (scans === 0) await sleep(2);
  await instance.stop();
  assert.equal(aborted, true, 'stop deve abortar o scan em andamento');
  assert.deepEqual(events, [], 'snapshot retornado depois do abort não pode despachar nem semear baseline');
  const scansAfterStop = scans;
  await sleep(40);
  assert.equal(await instance.runOnce(), 'stopped');
  assert.equal(scans, scansAfterStop, 'timer não dispara após stop');
});
