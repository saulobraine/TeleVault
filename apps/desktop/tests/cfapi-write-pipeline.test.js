'use strict';
// Phase 2 write pipeline: upload/requeue/conflict-copy decisions end to end
// against fakes (no SyncRoot, no sidecar, no network).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { CfApiSyncBridge } = require(path.join(ROOT, 'src/cfapi/sync-bridge.js'));
const { SyncStateTracker, toCfInSyncState, conflictCopyPath } = require(path.join(ROOT, 'src/cfapi/sync-state.js'));

const ROOT_PATH = 'C:/Vault';

/** Fake filesystem: `files` maps path -> { mtimeMs, open }. */
function makeFs(files) {
  return {
    stat(p) {
      const f = files[p];
      if (!f) throw new Error(`ENOENT ${p}`);
      return { isDirectory: () => false, mtimeMs: f.mtimeMs, size: f.size ?? 100 };
    },
    exists: (p) => Boolean(files[p]),
    isOpenForWriting: (p) => Boolean(files[p] && files[p].open),
  };
}

function makeHarness(files = {}) {
  const calls = [];
  const logs = [];
  const tracker = new SyncStateTracker();
  const uploads = {
    async uploadFile(p) { calls.push(['upload', p]); return { fileId: 'f', encSize: 1, size: 1 }; },
    async deleteFile(p) { calls.push(['delete', p]); },
    async renameFile(from, to) { calls.push(['rename', from, to]); },
    async conflictCopy(local, remote) { calls.push(['conflictCopy', local, remote]); return { fileId: 'c', encSize: 1, size: 1 }; },
  };
  const placeholders = {
    async setInSyncState(p, state) { calls.push(['state', p, state]); },
  };
  const bridge = new CfApiSyncBridge({
    syncRootPath: ROOT_PATH,
    fs: makeFs(files),
    tracker,
    uploads,
    placeholders,
    toCfInSyncState,
    log: (...a) => logs.push(a.join(' ')),
    now: () => 2000,
  });
  return { bridge, calls, logs, tracker, files };
}

test('arquivo fechado e limpo é enviado e marcado IN_SYNC', async () => {
  const { bridge, calls, tracker } = makeHarness({ [`${ROOT_PATH}/a.txt`]: { mtimeMs: 1000, open: false } });

  const state = await bridge.handle({ kind: 'change', path: `${ROOT_PATH}/a.txt`, at: 2000 });

  assert.equal(state, 'in-sync');
  assert.deepEqual(calls.filter((c) => c[0] === 'upload'), [['upload', `${ROOT_PATH}/a.txt`]]);
  const states = calls.filter((c) => c[0] === 'state').map((c) => c[2]);
  assert.deepEqual(states, [toCfInSyncState('not-in-sync'), toCfInSyncState('in-sync')]);
  assert.equal(tracker.stateOf(`${ROOT_PATH}/a.txt`), 'in-sync');
});

test('arquivo aberto para escrita é requisitado, nunca enviado pela metade', async () => {
  const p = `${ROOT_PATH}/aberto.bin`;
  const { bridge, calls, logs } = makeHarness({ [p]: { mtimeMs: 1999, open: true } });

  const state = await bridge.handle({ kind: 'change', path: p, at: 2000 });

  assert.equal(calls.filter((c) => c[0] === 'upload').length, 0, 'não pode enviar arquivo em escrita');
  assert.equal(state, 'not-in-sync', 'continua pendente');
  assert.ok(logs.some((l) => l.includes('adiando envio')), 'deve registrar o adiamento');
});

test('edição local concorrente com remota gera cópia de conflito, sem perder lado', async () => {
  const p = `${ROOT_PATH}/doc.txt`;
  // The local write must land strictly after the upload began — an mtime equal to
  // `at` is the very write being uploaded, not a newer edit (see sync-state.ts
  // LOCAL_EDIT_EPSILON_MS). Both sides moving is what makes this a conflict.
  const { bridge, calls, tracker } = makeHarness({ [p]: { mtimeMs: 2600, open: false } });
  tracker.observeRemoteChange(p, 2700);

  const state = await bridge.handle({ kind: 'change', path: p, at: 2500 });

  const copy = calls.find((c) => c[0] === 'conflictCopy');
  assert.ok(copy, 'deve criar cópia de conflito');
  assert.equal(copy[1], p, 'a cópia local vem do arquivo editado');
  assert.match(copy[2], /\(conflito .+\)\.txt$/, 'o destino leva o sufixo de conflito');
  assert.equal(state, 'in-sync');
});

test('falha de upload mantém o caminho pendente e o retry reenvia', async () => {
  const p = `${ROOT_PATH}/falha.txt`;
  let attempts = 0;
  const calls = [];
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: ROOT_PATH,
    fs: makeFs({ [p]: { mtimeMs: 1000, open: false } }),
    tracker,
    uploads: {
      async uploadFile() {
        attempts++;
        if (attempts === 1) throw new Error('DriveServer caiu');
        calls.push('upload-ok');
        return { fileId: 'f', encSize: 1, size: 1 };
      },
      async deleteFile() {},
      async renameFile() {},
      async conflictCopy() { return { fileId: 'c', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    toCfInSyncState,
    log: () => {},
    now: () => 2000,
  });

  const first = await bridge.handle({ kind: 'change', path: p, at: 2000 });
  assert.equal(first, 'not-in-sync');
  assert.equal(tracker.stateOf(p), 'not-in-sync');

  const retry = await bridge.retryPending();
  assert.equal(retry.retried, 1);
  assert.equal(retry.recovered, 1);
  assert.deepEqual(calls, ['upload-ok']);
  assert.equal(tracker.stateOf(p), 'in-sync');
});

test('delete remove o caminho do tracker e é encaminhado', async () => {
  const p = `${ROOT_PATH}/sumiu.txt`;
  const { bridge, calls, tracker } = makeHarness({});

  await bridge.handle({ kind: 'delete', path: p, at: 2000 });

  assert.deepEqual(calls.filter((c) => c[0] === 'delete'), [['delete', p]]);
  assert.equal(tracker.stateOf(p), 'unknown', 'path não deve ficar rastreado depois do delete');
});

test('rename envia origem e destino e move o estado', async () => {
  const from = `${ROOT_PATH}/velho.txt`;
  const to = `${ROOT_PATH}/novo.txt`;
  const { bridge, calls, tracker } = makeHarness({ [to]: { mtimeMs: 1000, open: false } });

  await bridge.handle({ kind: 'rename', path: to, fromPath: from, at: 2000 });

  assert.deepEqual(calls.filter((c) => c[0] === 'rename'), [['rename', from, to]]);
  assert.equal(tracker.stateOf(to), 'in-sync');
  assert.equal(tracker.stateOf(from), 'unknown');
});

test('conflictCopyPath é estável para o mesmo instante', () => {
  const at = Date.parse('2026-12-04T12:00:00Z');
  assert.equal(conflictCopyPath('C:/V/a.txt', at), conflictCopyPath('C:/V/a.txt', at));
  assert.notEqual(conflictCopyPath('C:/V/a.txt', at), conflictCopyPath('C:/V/a.txt', at + 1000));
});
