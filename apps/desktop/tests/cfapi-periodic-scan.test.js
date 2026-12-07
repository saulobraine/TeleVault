'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PeriodicLocalScanner } = require('../src/cfapi/periodic-scan');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { toCfInSyncState } = require('../src/cfapi/sync-state');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const { instance, events } = scanner({ scan: async () => [file('New/nested.txt')] });
  await instance.runOnce();
  assert.deepEqual(events, [{ kind: 'create', path: 'C:/SyncRoot/New/nested.txt', at: events[0].at }]);
  assert.equal(Number.isFinite(events[0].at), true);
  await instance.stop();
});

test('periodic scan: candidato usa lifecycle/bridge normal e chega ao upload fake', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-periodic-lifecycle-')).replace(/\\/g, '/');
  const target = path.join(root, 'new.txt');
  fs.writeFileSync(target, 'periodic payload');
  const uploads = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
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
    log: () => {},
  });
  t.after(async () => { await lifecycle.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  lifecycle.start();
  const { instance } = scanner({
    syncRootPath: root,
    scan: async () => [file('new.txt', { size: fs.statSync(target).size, mtimeMs: fs.statSync(target).mtimeMs })],
    getIndexNode: () => null,
    dispatch: (event) => lifecycle.handlePeriodicEvent(event),
  });

  await instance.runOnce();
  assert.deepEqual(uploads, [target.replace(/\\/g, '/')]);
  await instance.stop();
});

test('periodic scan: arquivo indexado e inalterado vira baseline sem novo evento', async () => {
  const { instance, events } = scanner({
    scan: async () => [file('known.txt')],
    getIndexNode: () => ({ type: 'file', size: 12 }),
  });
  await instance.runOnce();
  await instance.runOnce();
  assert.deepEqual(events, []);
  await instance.stop();
});

test('periodic scan: placeholders e probe desconhecido falham fechados', async () => {
  const { instance, events } = scanner({ scan: async () => [
    file('remote-placeholder.txt', { isPlaceholder: true }),
    file('probe-failed.txt', { placeholderKnown: false }),
    file('offline.txt', { hydrated: false }),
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
  await instance.runOnce(); // seed mtime 100
  fail = true;
  await instance.runOnce(); // must preserve baseline and not advance state
  fail = false;
  snapshot = [file('known.txt', { mtimeMs: 200 })];
  await instance.runOnce();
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
  await instance.runOnce();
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
  await instance.runOnce();
  assert.deepEqual(events, []);
  allow = true;
  await instance.runOnce();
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
  await instance.runOnce();
  assert.equal(scans, scansAfterStop, 'timer não dispara após stop');
});
