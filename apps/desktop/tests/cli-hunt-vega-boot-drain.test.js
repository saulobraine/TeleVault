'use strict';
// Audit hunt: pending local files must enter the upload queue automatically
// after boot discovery, without any Sincronizar button. TEMP + fakes only:
// fake sidecar send, fake index nodes, real lifecycle/bridge with fake uploads.
// Covers create/edit/rename/delete vs remote after boot completes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { PeriodicLocalScanner } = require('../src/cfapi/periodic-scan');
const { runBackgroundBootDiscovery } = require('../src/main/cfapi-helpers');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vega-bootdrain-')).replace(/\\/g, '/');
}

function makeLifecycle(root, calls) {
  const lifecycle = new CfApiLifecycle({
    syncRootPath: root,
    fs: { exists: fs.existsSync, stat: (p) => fs.statSync(p) },
    uploads: {
      async uploadFile(p) { calls.uploads.push(p.replace(/\\/g, '/')); return { fileId: `id-${calls.uploads.length}`, encSize: 1, size: 1 }; },
      async deleteFile(p) { calls.deletes.push(p.replace(/\\/g, '/')); },
      async renameFile(from, to) { calls.renames.push([String(from).replace(/\\/g, '/'), String(to).replace(/\\/g, '/')]); },
      async conflictCopy(p) { calls.conflicts.push(p); return { fileId: 'copy', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    isPlaceholder: async () => false,
    log: (...args) => calls.logs.push(args.join(' ')),
  });
  return lifecycle;
}

function ordinarySend(probeOverrides = {}) {
  return async (cmd) => {
    if (cmd.action === 'queryUsnJournal') return null;
    if (cmd.action === 'readUsnChanges') return { wrapped: true, nextUsn: 0, changes: [] };
    if (cmd.action === 'getPlaceholderInfo') {
      return { exists: true, isPlaceholder: false, hydrated: true, ...probeOverrides };
    }
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [] };
    return {};
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test('boot: novo/modificado/movido/removido local entram sozinhos na fila apos discovery', async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Disk state at boot.
  fs.writeFileSync(path.join(root, 'new.txt'), 'new payload');
  fs.writeFileSync(path.join(root, 'edited.txt'), 'edited payload v2');
  fs.writeFileSync(path.join(root, 'moved-to.txt'), 'moved payload');

  // Journal (last-known synced view): edited.txt + moved-from.txt known,
  // deleted.txt known but gone from disk, moved-to.txt unknown locally.
  // Keep 8 stable synced files on disk + journal so 1 delete (1/11 = 9.1%)
  // stays under the production 10% boot circuit-breaker.
  const journal = new SyncJournalStore(path.join(root, 'journal.json'));
  const stableNodes = [];
  for (let i = 1; i <= 8; i++) {
    const name = `stable-${i}.txt`;
    const filePath = path.join(root, name);
    fs.writeFileSync(filePath, 'ok');
    const stat = fs.statSync(filePath);
    const mtimeMs = Math.trunc(stat.mtimeMs);
    journal.upsert({
      path: name, type: 'file', remoteFileId: `rs-${i}`, size: stat.size, remoteMtimeMs: mtimeMs,
      localFileId: `loc-stable-${i}`, lastUsn: 0, localMtimeMs: mtimeMs, pinState: 'unspecified',
      hydrated: true, inSync: true, lastError: null, conflictOrigin: null,
    });
    stableNodes.push([`/${name}`, { path: `/${name}`, type: 'file', fileId: `rs-${i}`, size: stat.size, mtime: mtimeMs }]);
  }
  journal.upsert({
    path: 'edited.txt', type: 'file', remoteFileId: 'r1', size: 5, remoteMtimeMs: 100,
    localFileId: 'loc-edited', lastUsn: 0, localMtimeMs: 100, pinState: 'unspecified',
    hydrated: true, inSync: true, lastError: null, conflictOrigin: null,
  });
  journal.upsert({
    path: 'moved-from.txt', type: 'file', remoteFileId: 'r2', size: 13, remoteMtimeMs: 100,
    localFileId: 'loc-moved', lastUsn: 0, localMtimeMs: 100, pinState: 'unspecified',
    hydrated: true, inSync: true, lastError: null, conflictOrigin: null,
  });
  journal.upsert({
    path: 'deleted.txt', type: 'file', remoteFileId: 'r3', size: 7, remoteMtimeMs: 100,
    localFileId: 'loc-deleted', lastUsn: 0, localMtimeMs: 100, pinState: 'unspecified',
    hydrated: true, inSync: true, lastError: null, conflictOrigin: null,
  });
  journal.saveSync();

  // Remote index knows edited/moved-from/deleted, not new/moved-to.
  const indexStore = {
    nodes: new Map([
      ...stableNodes,
      ['/edited.txt', { path: '/edited.txt', type: 'file', fileId: 'r1', size: 5, mtime: 100 }],
      ['/moved-from.txt', { path: '/moved-from.txt', type: 'file', fileId: 'r2', size: 13, mtime: 100 }],
      ['/deleted.txt', { path: '/deleted.txt', type: 'file', fileId: 'r3', size: 7, mtime: 100 }],
    ]),
  };

  const calls = { uploads: [], deletes: [], renames: [], conflicts: [], logs: [] };
  const lifecycle = makeLifecycle(root, calls);
  lifecycle.start();
  t.after(async () => { await lifecycle.stop(); });

  const send = async (cmd) => {
    if (cmd.action === 'getPlaceholderInfo') {
      const rel = String(cmd.path).replace(/\\/g, '/');
      if (!fs.existsSync(path.join(root, rel))) {
        return { exists: false };
      }
      // moved-to carries the journal localFileId of moved-from (rename proof).
      if (rel === 'moved-to.txt') {
        return { exists: true, isPlaceholder: false, hydrated: true, fileId: 'loc-moved' };
      }
      return { exists: true, isPlaceholder: false, hydrated: true };
    }
    if (cmd.action === 'queryUsnJournal') return null;
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [] };
    return {};
  };

  await runBackgroundBootDiscovery({
    syncRootPath: root,
    indexStore,
    journal,
    send,
    cacheEvictor: { async evictIfNeeded() { return []; } },
    folderStatus: null,
    forwardEvent: (event) => lifecycle.handleSidecarEvent(event),
    log: (...args) => calls.logs.push(args.join(' ')),
  });

  const drained = await waitFor(() => calls.uploads.length >= 2 && calls.deletes.length >= 1 && calls.renames.length >= 1);
  t.diagnostic(`uploads=${JSON.stringify(calls.uploads)} deletes=${JSON.stringify(calls.deletes)} renames=${JSON.stringify(calls.renames)} logs=${JSON.stringify(calls.logs.slice(0, 8))}`);
  assert.equal(drained, true, 'pendentes nao drenaram sozinhos apos boot');
  assert.ok(calls.uploads.some((p) => p.endsWith('/new.txt')), `new.txt faltou: ${JSON.stringify(calls.uploads)}`);
  assert.ok(calls.uploads.some((p) => p.endsWith('/edited.txt')), `edited.txt faltou: ${JSON.stringify(calls.uploads)}`);
  assert.deepEqual(calls.deletes.map((p) => p.split('/').pop()), ['deleted.txt']);
  assert.equal(calls.renames.length, 1);
  assert.ok(calls.renames[0][0].endsWith('/moved-from.txt') && calls.renames[0][1].endsWith('/moved-to.txt'), JSON.stringify(calls.renames));
});

test('boot: probe inconclusivo no discovery nao enterra o pendente no baseline do scanner', async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'deferred.txt'), 'deferred payload');

  const journal = new SyncJournalStore(path.join(root, 'journal.json'));
  journal.saveSync();

  const calls = { uploads: [], deletes: [], renames: [], conflicts: [], logs: [] };
  const lifecycle = makeLifecycle(root, calls);
  lifecycle.start();
  t.after(async () => { await lifecycle.stop(); });

  // Boot probe inconclusive: file exists but isPlaceholder unknown -> discovery defers.
  const bootSend = async (cmd) => {
    if (cmd.action === 'getPlaceholderInfo') return { exists: true, hydrated: true };
    if (cmd.action === 'queryUsnJournal') return null;
    if (cmd.action === 'getDiskAllocationStats') return { hydratedFiles: [] };
    return {};
  };
  let seededEntries = null;
  await runBackgroundBootDiscovery({
    syncRootPath: root,
    indexStore: { nodes: new Map() },
    journal,
    send: bootSend,
    cacheEvictor: { async evictIfNeeded() { return []; } },
    folderStatus: null,
    forwardEvent: (event) => lifecycle.handleSidecarEvent(event),
    onDiskSnapshot: (entries) => { seededEntries = entries; },
    log: () => {},
  });
  assert.deepEqual(calls.uploads, [], 'probe inconclusivo nao pode enfileirar no boot');

  // Periodic scanner seeded exactly like CfApiRuntime does from the boot snapshot.
  const dispatched = [];
  const scanner = new PeriodicLocalScanner({
    syncRootPath: root,
    intervalMs: 60000,
    scan: async () => [{
      path: 'deferred.txt', type: 'file', size: 16, mtimeMs: 4242,
      localFileId: null, pinState: 'unspecified', hydrated: true,
      isPlaceholder: false, placeholderKnown: true,
    }],
    getIndexNode: () => null,
    dispatch: async (event) => { dispatched.push(event); return lifecycle.handlePeriodicEvent(event); },
    log: (...args) => calls.logs.push(args.join(' ')),
  });
  if (seededEntries) scanner.seedBaseline(seededEntries);
  const status = await scanner.runOnce();
  const drainedUpload = await waitFor(() => calls.uploads.some((p) => p.endsWith('/deferred.txt')));
  t.diagnostic(`status=${status} dispatched=${JSON.stringify(dispatched.map((e) => [e.kind, e.path]))} uploads=${JSON.stringify(calls.uploads)} seeded=${JSON.stringify(seededEntries)}`);
  assert.equal(status, 'completed');
  assert.equal(drainedUpload, true, 'pendente deferido no boot nunca entrou na fila pelo scanner');
  await scanner.stop();
});
