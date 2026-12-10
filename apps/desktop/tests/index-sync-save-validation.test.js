'use strict';
// Fake-deps tests for IndexSyncCoordinator.saveSync input validation.
// No disk, network, Electron or sidecar: malformed entries must reject
// before any mutation of index.liveMeta().

const test = require('node:test');
const assert = require('node:assert/strict');
const { IndexSyncCoordinator } = require('../src/engine/index-sync-coordinator');

function validDialog(key) {
  return { key, title: 'Conversa', kind: 'grupo', ref: { type: 'chat', id: 222 }, on: true, criador: false };
}

function makeCoordinator() {
  const calls = { changed: 0, saveConfig: 0 };
  const cfg = {};
  const meta = {
    sync: {
      chats: {
        existente: { key: 'existente', title: 'Antiga', kind: 'grupo', ref: { type: 'chat', id: 1 }, on: true, at: 5 },
      },
    },
  };
  const index = {
    liveMeta: () => meta,
    changed: () => { calls.changed += 1; },
  };
  const deps = {
    dataDir: 'unused',
    index,
    pastas: { list: () => [] },
    getConfig: () => cfg,
    saveConfig: () => { calls.saveConfig += 1; },
    getTg: () => null,
    getServer: () => null,
    getMasterKey: () => null,
    setRemoteLockedIndex: () => {},
    isStopping: () => false,
    serial: async (fn) => fn(),
    log: () => {},
    emit: () => {},
    audit: () => {},
  };
  return { coordinator: new IndexSyncCoordinator(deps), index, calls };
}

test('saveSync com entrada nula no meio rejeita sem tocar o meta', () => {
  const { coordinator, index, calls } = makeCoordinator();
  const before = JSON.stringify(index.liveMeta());
  assert.throws(
    () => coordinator.saveSync({ conversas: [validDialog('nova'), null, validDialog('outra')] }),
    /inválida/i,
  );
  assert.equal(JSON.stringify(index.liveMeta()), before);
  assert.equal(calls.changed, 0);
  assert.equal(calls.saveConfig, 0);
});

test('saveSync com key não-string rejeita sem tocar o meta', () => {
  const { coordinator, index, calls } = makeCoordinator();
  const before = JSON.stringify(index.liveMeta());
  const bad = { ...validDialog('x'), key: 42 };
  assert.throws(() => coordinator.saveSync({ conversas: [bad] }), /inválida/i);
  assert.equal(JSON.stringify(index.liveMeta()), before);
  assert.equal(calls.changed, 0);
});

test('saveSync com ref nulo rejeita sem tocar o meta', () => {
  const { coordinator, index, calls } = makeCoordinator();
  const before = JSON.stringify(index.liveMeta());
  const bad = { ...validDialog('x'), ref: null };
  assert.throws(() => coordinator.saveSync({ conversas: [bad] }), /inválida/i);
  assert.equal(JSON.stringify(index.liveMeta()), before);
  assert.equal(calls.changed, 0);
});

test('saveSync com lista válida aplica normalmente', () => {
  const { coordinator, index, calls } = makeCoordinator();
  coordinator.saveSync({ conversas: [validDialog('nova')], auto: true });
  assert.equal(index.liveMeta().sync.chats.nova.on, true);
  assert.equal(index.liveMeta().sync.chats.nova.title, 'Conversa');
  assert.equal(calls.changed, 1);
  assert.equal(calls.saveConfig, 1);
});

test('saveSync sem conversas não rejeita', () => {
  const { coordinator } = makeCoordinator();
  assert.doesNotThrow(() => coordinator.saveSync({}));
});
