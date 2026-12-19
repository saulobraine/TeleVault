'use strict';
// Repro of the boot race: boot discovery forwards events BEFORE
// lifecycle.start() has run (runtime arms scanner, defers lifecycle.start to
// setImmediate, fires boot discovery without awaiting it). handleSidecarEvent
// returns resolved-пromise and drops the event when !_running; the periodic
// scanner baseline seeded from the same snapshot then hides the pending file
// forever (known-indexed branch seeds baseline without dispatch).
// TEMP + fakes only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { PeriodicLocalScanner } = require('../src/cfapi/periodic-scan');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vega-bootrace-')).replace(/\\/g, '/');
}

test('race: evento de discovery antes de lifecycle.start() é perdido e baseline esconde o pendente', async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'pending.txt');
  fs.writeFileSync(target, 'pending payload');
  const stat = fs.statSync(target);

  const uploads = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    fs: { exists: fs.existsSync, stat: (p) => fs.statSync(p) },
    uploads: {
      async uploadFile(p) { uploads.push(p.replace(/\\/g, '/')); return { fileId: 'id', encSize: 1, size: 1 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'c', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    isPlaceholder: async () => false,
    now: () => stat.mtimeMs + 10,
    log: () => {},
  });
  t.after(async () => { await lifecycle.stop(); });

  // Exactly what _runBackgroundBootDiscovery does via _forwardLifecycleEvent
  // when it wins the race against setImmediate(lifecycle.start):
  await lifecycle.handleSidecarEvent({ event: 'fileClosed', path: 'pending.txt', isPlaceholder: false });
  assert.deepEqual(uploads, [], 'pre-start event must be dropped by current guard (repro precondition)');

  lifecycle.start();

  // Scanner seeded from the boot disk snapshot, like CfApiRuntime.onDiskSnapshot.
  const scanner = new PeriodicLocalScanner({
    syncRootPath: root,
    intervalMs: 60000,
    scan: async () => [{
      path: 'pending.txt', type: 'file', size: stat.size, mtimeMs: stat.mtimeMs,
      localFileId: null, pinState: 'unspecified', hydrated: true,
      isPlaceholder: false, placeholderKnown: true,
    }],
    // File already exists in the remote/local index view (size matches disk).
    getIndexNode: () => ({ type: 'file', size: stat.size }),
    dispatch: (event) => lifecycle.handlePeriodicEvent(event),
    log: () => {},
  });
  scanner.seedBaseline([{
    path: 'pending.txt', type: 'file', size: stat.size, mtimeMs: stat.mtimeMs,
    localFileId: null, pinState: 'unspecified', hydrated: true,
    isPlaceholder: false, placeholderKnown: true,
  }]);
  const status = await scanner.runOnce();
  await new Promise((resolve) => setTimeout(resolve, 50));
  t.diagnostic(`status=${status} uploads=${JSON.stringify(uploads)}`);
  assert.equal(status, 'completed');
  assert.ok(
    uploads.some((p) => p.endsWith('/pending.txt')),
    'BUG REPRODUZIDO: pendente perdido na janela pre-start nunca entrou na fila',
  );
  await scanner.stop();
});

test('race: discovery completa apos lifecycle.start() drena normalmente (controle)', async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'ok.txt');
  fs.writeFileSync(target, 'ok payload');
  const stat = fs.statSync(target);
  const uploads = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    fs: { exists: fs.existsSync, stat: (p) => fs.statSync(p) },
    uploads: {
      async uploadFile(p) { uploads.push(p.replace(/\\/g, '/')); return { fileId: 'id', encSize: 1, size: 1 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'c', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    isPlaceholder: async () => false,
    now: () => stat.mtimeMs + 10,
    log: () => {},
  });
  t.after(async () => { await lifecycle.stop(); });
  lifecycle.start();
  await lifecycle.handleSidecarEvent({ event: 'fileClosed', path: 'ok.txt', isPlaceholder: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(uploads.some((p) => p.endsWith('/ok.txt')), `controle falhou: ${JSON.stringify(uploads)}`);
});
