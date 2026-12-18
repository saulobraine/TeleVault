'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runBootDiscovery } = require('../src/cfapi/discovery');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

test('runBootDiscovery faz fallback para runThreeWayWalk e salva journal quando queryUsnJournal lanca 0x80070001', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-usn-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const journalPath = path.join(dir, 'cfapi-sync-journal.db');
  const journal = new SyncJournalStore(journalPath);
  journal.setJournalMeta('old-journal-id', 100);
  journal.saveSync();

  const created = [];
  const usnError = new Error('FSCTL_QUERY_USN_JOURNAL: Função incorreta. (0x80070001)');

  await runBootDiscovery({
    journal,
    remoteEntries: [],
    diskEntries: [
      {
        path: 'Docs/pendente.pdf',
        type: 'file',
        size: 1234,
        mtimeMs: 1700000000000,
        localFileId: 'fid-1',
        pinState: 'unspecified',
        hydrated: true,
      },
    ],
    usnSource: {
      async queryUsnJournal() {
        throw usnError;
      },
      async readUsnChanges() {
        throw new Error('nao deve ser chamado se queryUsnJournal falhou');
      },
    },
    onLocalCreate: async (relPath) => { created.push(relPath); },
    onLocalEdit: async () => {},
    onLocalRename: async () => {},
    onLocalDelete: async () => {},
    onPinChange: async () => {},
  });

  await journal.flush();
  assert.deepEqual(created, ['Docs/pendente.pdf']);
  assert.equal(fs.existsSync(journalPath), true);
});

test('runBootDiscovery ignora pastas (dir), placeholders desidratados e arquivos ja presentes em remoteEntries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-reconcile-skip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const journal = new SyncJournalStore(path.join(dir, 'cfapi-sync-journal.db'));
  const created = [];
  const edited = [];

  await runBootDiscovery({
    journal,
    remoteEntries: [
      { path: 'Docs/nuvem.pdf', type: 'file', id: 'fid-cloud', size: 500, mtimeMs: 1000 },
    ],
    diskEntries: [
      { path: 'Docs', type: 'dir', size: 0, mtimeMs: 0, localFileId: null, pinState: 'unspecified', hydrated: true },
      { path: 'Docs/desidratado.pdf', type: 'file', size: 2048, mtimeMs: 1000, localFileId: null, pinState: 'unspecified', hydrated: false },
      { path: 'Docs/nuvem.pdf', type: 'file', size: 500, mtimeMs: 1000, localFileId: 'fid-cloud', pinState: 'unspecified', hydrated: true },
      { path: 'Docs/local-novo.txt', type: 'file', size: 42, mtimeMs: 2000, localFileId: null, pinState: 'unspecified', hydrated: true },
    ],
    onLocalCreate: async (relPath) => { created.push(relPath); },
    onLocalEdit: async (relPath) => { edited.push(relPath); },
    onLocalRename: async () => {},
    onLocalDelete: async () => {},
    onPinChange: async () => {},
  });

  assert.deepEqual(created, ['Docs/local-novo.txt']);
  assert.deepEqual(edited, []);
});
