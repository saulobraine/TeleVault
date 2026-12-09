'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav/server');
const { deleteOrphanParts } = require('../src/webdav/orphans');
const { rollbackUploadedParts } = require('../src/webdav/put-upload');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const partNoChat = { msgId: 42, size: 10, encSize: 12 };
const partChannel = { msgId: 43, size: 5, encSize: 6, chat: { type: 'channel', id: 7 }, dono: true };

test('journal persiste, deduplica por tag e descarta por parte', async (t) => {
  const dir = tempDir(t, 'tv-journal-');
  const journal = new OrphanDeleteJournal(dir);
  await journal.record([partNoChat, partChannel, partNoChat]);
  const reloaded = await new OrphanDeleteJournal(dir).load();
  assert.deepEqual(reloaded.map((p) => p.msgId), [42, 43], 'record deve deduplicar e persistir');
  await journal.discard([partNoChat]);
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [43]);
  await journal.discard([partChannel]);
  assert.deepEqual(await journal.load(), []);
});

test('deleteOrphanParts retorna só as partes do grupo cuja deleção falhou', async () => {
  const deleted = [];
  const storage = {
    async deleteMessages(ids) {
      if (ids.includes(42)) throw new Error('telegram-down');
      deleted.push(...ids);
    },
  };
  const index = { usedTags: () => new Set() };
  const failed = await deleteOrphanParts(storage, index, () => {}, [partNoChat, partChannel]);
  assert.deepEqual(failed.map((p) => p.msgId), [42], 'falha não pode ser engolida em silêncio');
  assert.deepEqual(deleted, [43]);
});

test('rollbackUploadedParts retorna só as partes do grupo cuja deleção falhou', async () => {
  const deleted = [];
  const ctx = {
    log() {},
    storage: {
      async deleteMessages(ids, chat) {
        if (chat && chat.id === 7) throw new Error('telegram-down');
        deleted.push(...ids);
      },
    },
  };
  const parts = [
    { msgId: 99, size: 1, chat: { type: 'channel', id: 7 } },
    { msgId: 100, size: 1, chat: { type: 'channel', id: 8 } },
  ];
  const failed = await rollbackUploadedParts(ctx, parts, null);
  assert.deepEqual(failed.map((p) => p.msgId), [99]);
  assert.deepEqual(deleted, [100]);
});

function makeServer(t, { failDelete }) {
  const dir = tempDir(t, 'tv-sweep-');
  const idx = new IndexStore(path.join(dir, 'index.json'));
  idx.load();
  const deleted = [];
  const logs = [];
  const storage = {
    async deleteMessages(ids) {
      if (failDelete) throw new Error('telegram-down');
      deleted.push(...ids);
    },
    async uploadFile() { throw new Error('unused'); },
  };
  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    log: (...args) => logs.push(args.join(' ')),
  });
  return { srv, idx, dir, deleted, logs };
}

test('sweepOrphanDeletes mantém no journal a deleção que falhou e limpa a que sucedeu', async (t) => {
  let fail = true;
  const { srv, dir, deleted } = makeServer(t, { failDelete: false });
  srv.storage.deleteMessages = async (ids) => {
    if (fail) throw new Error('telegram-down');
    deleted.push(...ids);
  };
  const journal = new OrphanDeleteJournal(path.join(dir, 'checkpoints'));
  await journal.record([partNoChat]);
  await srv.sweepOrphanDeletes();
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [42], 'falha deve permanecer jornalizada');
  fail = false;
  await srv.sweepOrphanDeletes();
  assert.deepEqual(deleted, [42]);
  assert.deepEqual(await journal.load(), [], 'sucesso deve sair do journal');
});

test('sweepOrphanDeletes nunca apaga parte ainda referenciada pelo índice', async (t) => {
  const { srv, dir, deleted } = makeServer(t, { failDelete: false });
  srv.index.putFile('/keep.bin', { size: 1, parts: [{ msgId: 55, size: 1 }], fileId: 'f55', wrappedKey: { v: 1, iv: '', tag: '', ct: '' } });
  const journal = new OrphanDeleteJournal(path.join(dir, 'checkpoints'));
  await journal.record([{ msgId: 55, size: 1 }]);
  await srv.sweepOrphanDeletes();
  assert.deepEqual(deleted, [], 'parte referenciada não pode ser deletada');
  assert.deepEqual(await journal.load(), [], 'referenciada sai do journal sem deleção');
});
function makeServerNoStorage(t, checkpointDir) {
  const dir = tempDir(t, 'tv-coordinator-orphans-');
  const idx = new IndexStore(path.join(dir, 'index.json'));
  idx.load();
  const logs = [];
  const srv = new DriveServer({
    index: idx,
    storage: null,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: checkpointDir || path.join(dir, 'checkpoints'),
    log: (...args) => logs.push(args.join(' ')),
  });
  return { srv, dir, logs };
}

test('_deleteOrphans sem storage e com journal ENOSPC não afirma retenção no journal', async (t) => {
  const dir = tempDir(t, 'tv-coordinator-enospc-');
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x', 'utf8');
  const idx = new IndexStore(path.join(dir, 'index.json'));
  idx.load();
  const logs = [];
  const srv = new DriveServer({
    index: idx,
    storage: null,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(blocker, 'checkpoints'),
    log: (...args) => logs.push(args.join(' ')),
  });
  await srv._deleteOrphans([partNoChat]);
  assert.ok(logs.some((line) => line.includes('Não consegui jornalizar partes órfãs (coordinator)')), 'falha do journal fica no log');
  assert.ok(!logs.some((line) => line.includes('retidas no journal')), 'retenção não pode ser afirmada sem escrita real');
  assert.ok(logs.some((line) => line.includes('NÃO jornalizadas')), 'ramo falso nomeia a ausência de journal');
});

test('_deleteOrphans sem storage e com journal saudável afirma retenção no journal', async (t) => {
  const { srv, logs } = makeServerNoStorage(t);
  await srv._deleteOrphans([partNoChat]);
  assert.ok(logs.some((line) => line.includes('Partes órfãs retidas no journal (storage indisponível): 1')));
});

test('_deleteOrphans sem storage e sem partes segue afirmando retenção', async (t) => {
  const { srv, logs } = makeServerNoStorage(t);
  await srv._deleteOrphans([]);
  assert.ok(logs.some((line) => line.includes('Partes órfãs retidas no journal (storage indisponível): 0')));
});
