'use strict';
// Edge matrix for the crash-resume planner fix: localIndex fingerprint equals
// disk but the index entry diverges in type, existence or metadata quality.
// classify must not call such items unchanged based on the index alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncPlan } = require('../src/cfapi/sync-planner');

function fileEntry(overrides = {}) {
  return {
    path: 'a.txt',
    type: 'file',
    exists: true,
    size: 10,
    mtimeMs: 100,
    metadataKnown: true,
    ...overrides,
  };
}

function probeFor(overrides = {}) {
  return {
    path: 'a.txt',
    exists: true,
    isPlaceholder: false,
    hydrated: true,
    ...overrides,
  };
}

function planSingleItem(options = {}) {
  const snapshot = {
    syncRootPath: 'C:\\SyncRoot',
    indexRevision: 4,
    remoteEntries: options.remoteEntries || [],
    localEntries: options.localEntries || [fileEntry()],
    localIndexEntries: options.localIndexEntries || [],
    baseEntries: options.baseEntries || [],
    probes: options.probes || [probeFor()],
  };
  const plan = createSyncPlan(snapshot, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(plan.items.length, 1);
  return plan.items[0];
}
test('M1 legitimo: indice local file igual ao disco sem remoto classifica unchanged', () => {
  const item = planSingleItem({ localIndexEntries: [fileEntry()] });
  assert.equal(item.status, 'unchanged');
  assert.equal(item.reason, 'local-index-matches-disk-remote-unpublished');
});

test('M2 tipo divergente: indice local dir com fingerprint igual ao disco file nao pode ser unchanged', () => {
  const item = planSingleItem({
    localIndexEntries: [fileEntry({ type: 'dir' })],
  });
  assert.ok(
    item.status === 'conflict' || item.status === 'upload-eligible',
    'esperado conflict/upload-eligible, veio ' + item.status + '/' + item.reason,
  );
});

test('M3 disco dir com indice local file segue unchanged de container (pre-existente)', () => {
  const item = planSingleItem({
    localEntries: [fileEntry({ path: 'pasta', type: 'dir' })],
    localIndexEntries: [fileEntry({ path: 'pasta', type: 'file' })],
    probes: [probeFor({ path: 'pasta' })],
  });
  assert.equal(item.status, 'unchanged');
  assert.equal(item.reason, 'directory-container');
});

test('M4 tombstone: entrada de indice local com exists=false nao prova match com o disco', () => {
  const item = planSingleItem({
    localIndexEntries: [fileEntry({ exists: false })],
  });
  assert.equal(item.status, 'upload-eligible', 'veio ' + item.status + '/' + item.reason);
});

test('M5 metadado incompleto: entrada de indice local com metadataKnown=false nao pode ser unchanged', () => {
  const item = planSingleItem({
    localIndexEntries: [fileEntry({ metadataKnown: false })],
  });
  assert.ok(
    item.status === 'upload-eligible' || item.status === 'skipped-unknown',
    'esperado upload-eligible/skipped-unknown, veio ' + item.status + '/' + item.reason,
  );
});

test('M6 fingerprint divergente do disco volta a upload-eligible', () => {
  const item = planSingleItem({
    localIndexEntries: [fileEntry({ size: 999 })],
  });
  assert.equal(item.status, 'upload-eligible');
  assert.equal(item.reason, 'remote-entry-absent');
});

test('M7 sem entrada no indice local volta a upload-eligible', () => {
  const item = planSingleItem({ localIndexEntries: [] });
  assert.equal(item.status, 'upload-eligible');
  assert.equal(item.reason, 'remote-entry-absent');
});

test('M8 probe placeholder continua skipped-unknown mesmo com indice local igual', () => {
  const item = planSingleItem({
    localIndexEntries: [fileEntry()],
    probes: [probeFor({ isPlaceholder: true, hydrated: false })],
  });
  assert.equal(item.status, 'skipped-unknown');
});

test('M9 remoto presente e defasado fica fora do fix: nao classifica unchanged pelo indice local', () => {
  const item = planSingleItem({
    remoteEntries: [fileEntry({ size: 777 })],
    localIndexEntries: [fileEntry()],
  });
  assert.notEqual(item.status, 'unchanged');
});

test('M10 base presente, remoto ausente e mudanca ja no indice local: unchanged de retomada', () => {
  const item = planSingleItem({
    baseEntries: [fileEntry({ size: 1, mtimeMs: 1 })],
    localIndexEntries: [fileEntry()],
  });
  assert.equal(item.status, 'unchanged');
  assert.equal(item.reason, 'local-index-matches-disk-remote-unpublished');
});

test('M11 contentHash igual prova match mesmo com size/mtime divergentes', () => {
  const item = planSingleItem({
    localEntries: [fileEntry({ contentHash: 'abc123' })],
    localIndexEntries: [fileEntry({ size: 999, mtimeMs: 999, contentHash: 'ABC123' })],
  });
  assert.equal(item.status, 'unchanged');
  assert.equal(item.reason, 'local-index-matches-disk-remote-unpublished');
});

test('M12 entrada de indice local sem fingerprint nao classifica unchanged', () => {
  const item = planSingleItem({
    localIndexEntries: [{ path: 'a.txt', type: 'file', exists: true, metadataKnown: true }],
  });
  assert.equal(item.status, 'upload-eligible');
});