'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSidecarPlaceholderOps,
  createSidecarUsnSource,
  scanDiskEntries,
} = require('../src/main/cfapi-runtime');
const { SyncRootWatcher } = require('../src/cfapi/watcher');
const { SuppressedPaths } = require('../src/cfapi/reconciler');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');
const { runBootDiscovery } = require('../src/cfapi/discovery');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-wiring-'));
}

test('createSidecarPlaceholderOps sends action names and from/to for rename', async () => {
  const dir = makeTempDir();
  const sent = [];
  const ops = createSidecarPlaceholderOps(dir, async (cmd) => {
    sent.push(cmd);
    return {};
  });

  await ops.createPlaceholder('a.txt', { path: 'a.txt', type: 'file', id: '1', size: 10, mtimeMs: 100 });
  await ops.updatePlaceholder('a.txt', { entry: { path: 'a.txt', type: 'file', id: '1', size: 20, mtimeMs: 200 }, dehydrate: true });
  await ops.renamePlaceholder('a.txt', 'b.txt');
  await ops.deletePlaceholder('b.txt');

  assert.equal(sent[0].action, 'createPlaceholder');
  assert.equal(sent[1].action, 'updatePlaceholder');
  assert.deepEqual(sent[2], { action: 'renamePlaceholder', from: 'a.txt', to: 'b.txt' });
  assert.deepEqual(sent[3], { action: 'deletePlaceholder', path: 'b.txt' });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('SyncRootWatcher suppresses events for paths in SuppressedPaths', async () => {
  const dir = makeTempDir();
  const suppressed = new SuppressedPaths(5000);
  suppressed.suppress('echo.txt');

  const events = [];
  const watcher = new SyncRootWatcher({
    syncRootPath: dir,
    debounceMs: 20,
    suppressed,
    onEvent: (evt) => events.push(evt),
  });
  watcher.start();

  fs.writeFileSync(path.join(dir, 'echo.txt'), 'ignored');
  await new Promise((r) => setTimeout(r, 80));
  watcher.stop();

  assert.equal(events.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createSidecarUsnSource and scanDiskEntries feed runBootDiscovery', async () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'doc.txt'), 'hello');

  const sent = [];
  const send = async (cmd) => {
    sent.push(cmd);
    if (cmd.action === 'queryUsnJournal') return { journalId: 'j-1', nextUsn: 10 };
    if (cmd.action === 'readUsnChanges') {
      assert.equal(cmd.startUsn, 5);
      assert.equal(cmd.sinceUsn, undefined);
      return { wrapped: false, nextUsn: 12, changes: [{ usn: 11, path: 'doc.txt', reasonFlags: 0x00000001 }] };
    }
    if (cmd.action === 'getPlaceholderInfo') return { fileId: 'loc-1', pinState: 'pinned', hydrated: true };
    return {};
  };

  const usnSource = createSidecarUsnSource(dir, send);
  const diskEntries = await scanDiskEntries(dir, send);
  assert.equal(diskEntries.length, 1);
  assert.equal(diskEntries[0].localFileId, 'loc-1');
  assert.equal(diskEntries[0].pinState, 'pinned');

  const journal = new SyncJournalStore(path.join(dir, '.sync_journal.db'));
  journal.setJournalMeta('j-1', 5);

  const edits = [];
  await runBootDiscovery({
    journal,
    remoteEntries: [],
    diskEntries,
    usnSource,
    onLocalCreate: async () => {},
    onLocalEdit: async (p) => { edits.push(p); },
    onLocalRename: async () => {},
    onLocalDelete: async () => {},
    onPinChange: async () => {},
  });

  assert.deepEqual(edits, ['doc.txt']);
  assert.equal(journal.lastUsn, 12);

  fs.rmSync(dir, { recursive: true, force: true });
});
