'use strict';
// Refactor proof: assertRuntimeBoundToRoot is the single root-binding guard
// shared by sync-bidirectional and sweep-orphans. Same messages, same
// fail-closed behavior; win32 case-insensitive, separator-tolerant.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const DESKTOP_DIR = process.env.TELEVAULT_DESKTOP_DIR
  ? path.resolve(process.env.TELEVAULT_DESKTOP_DIR)
  : path.resolve(__dirname, '..');
const { assertRuntimeBoundToRoot } = require(path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js'));

const SUFFIX_SYNC = 'nenhuma ação foi iniciada.';
const SUFFIX_SWEEP = 'nenhuma parte foi apagada.';

test('root-binding: aceita mesmo root (com barra final e caixa)', () => {
  assert.doesNotThrow(() => assertRuntimeBoundToRoot('C:\\SyncRoot', { syncRootPath: 'C:\\SyncRoot\\' }, SUFFIX_SYNC));
  if (process.platform === 'win32') {
    assert.doesNotThrow(() => assertRuntimeBoundToRoot('c:\\syncroot', { syncRootPath: 'C:\\SyncRoot' }, SUFFIX_SWEEP));
  }
});

test('root-binding: rejeita root divergente com sufixo do comando', () => {
  assert.throws(
    () => assertRuntimeBoundToRoot('C:\\Requested', { syncRootPath: 'C:\\Different' }, SUFFIX_SYNC),
    /outro SyncRoot; nenhuma ação foi iniciada\./,
  );
  assert.throws(
    () => assertRuntimeBoundToRoot('C:\\Requested', { syncRootPath: 'C:\\Different' }, SUFFIX_SWEEP),
    /outro SyncRoot; nenhuma parte foi apagada\./,
  );
});

test('root-binding: rejeita runtime sem SyncRoot declarado', () => {
  assert.throws(() => assertRuntimeBoundToRoot('C:\\SyncRoot', { syncRootPath: '' }, SUFFIX_SYNC), /não declarou seu SyncRoot/);
  assert.throws(() => assertRuntimeBoundToRoot('C:\\SyncRoot', {}, SUFFIX_SYNC), /não declarou seu SyncRoot/);
});
