'use strict';
// Fake-deps tests for IndexSyncCoordinator.applyRemote merge wiring.
// No disk, network, Electron or sidecar: readBase/writeBase are stubbed per test.

const test = require('node:test');
const assert = require('node:assert/strict');
const { IndexSyncCoordinator } = require('../src/engine/index-sync-coordinator');

function fileNode(path, size) {
  return { path, type: 'file', size, mtime: 100, fileId: `id-${size}`, parts: [{ msgId: size, size }] };
}

function makeCoordinator({ base, local }) {
  const calls = { fromJSON: 0, saveNow: 0, changed: 0, saveConfig: 0, writeBase: null, logs: [], emits: 0, appliedJson: null };
  const index = {
    meta: {},
    liveMeta() { return this.meta; },
    revision() { return local.rev; },
    toJSON: () => structuredClone(local),
    fromJSON: (json) => { calls.fromJSON += 1; calls.appliedJson = json; },
    saveNow: () => { calls.saveNow += 1; },
    flushSave: async () => { calls.flushSave = (calls.flushSave || 0) + 1; },
    changed: () => { calls.changed += 1; },
    stats: () => ({ files: 0, dirs: 0, bytes: 0 }),
  };
  const deps = {
    dataDir: 'unused',
    index,
    pastas: { list: () => [] },
    getConfig: () => ({}),
    saveConfig: () => { calls.saveConfig += 1; },
    getTg: () => null,
    getServer: () => null,
    getMasterKey: () => null,
    setRemoteLockedIndex: () => {},
    isStopping: () => false,
    serial: async (fn) => fn(),
    log: (...args) => { calls.logs.push(args.join(' ')); },
    emit: () => { calls.emits += 1; },
    audit: () => {},
  };
  const coordinator = new IndexSyncCoordinator(deps);
  coordinator.readBase = () => structuredClone(base);
  coordinator.writeBase = (json) => { calls.writeBase = json; };
  return { coordinator, calls };
}

test('applyRemote com conflito modify-modify não publica nada e expõe estado bloqueado', () => {
  const base = { rev: 1, nodes: [fileNode('/a.txt', 10)], meta: {} };
  const local = { rev: 1, nodes: [fileNode('/a.txt', 20)], meta: {} };
  const remote = { rev: 1, nodes: [fileNode('/a.txt', 30)], meta: {} };
  const { coordinator, calls } = makeCoordinator({ base, local });
  const applied = coordinator.applyRemote({ msgId: 9, data: structuredClone(remote) });
  assert.equal(applied, false);
  assert.equal(calls.fromJSON, 0);
  assert.equal(calls.saveNow, 0);
  assert.equal(calls.writeBase, null);
  assert.equal(calls.saveConfig, 0);
  assert.deepEqual(coordinator.mergeBlocked.paths, ['/a.txt']);
  assert.deepEqual(coordinator.syncInfo().mergeBlocked.paths, ['/a.txt']);
  assert.ok(calls.logs.some((line) => line.includes('/a.txt')));
});

test('applyRemote sem conflito aplica, persiste e avança a base', () => {
  const base = { rev: 1, nodes: [fileNode('/a.txt', 10)], meta: {} };
  const local = structuredClone(base);
  const remote = { rev: 2, nodes: [fileNode('/a.txt', 10), fileNode('/b.txt', 5)], meta: {} };
  const { coordinator, calls } = makeCoordinator({ base, local });
  const applied = coordinator.applyRemote({ msgId: 10, data: structuredClone(remote) });
  assert.equal(applied, true);
  assert.equal(calls.fromJSON, 1);
  assert.deepEqual(calls.appliedJson.nodes.map((node) => node.path), ['/a.txt', '/b.txt']);
  assert.equal(calls.saveNow, 1);
  assert.deepEqual(calls.writeBase, remote);
  assert.equal(coordinator.mergeBlocked, null);
});
