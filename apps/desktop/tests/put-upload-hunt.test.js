'use strict';

// Put-upload hunt probes (Marlowe): partial rollback across chats sharing a
// msgId value, end-to-end through journal discard; and checkpoint survival
// across a crash between part upload and journal write. TEMP + fakes only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
const { rollbackUploadedParts } = require('../src/webdav/put-upload');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rollback parcial: falha no chat 7 retem so a parte do chat 7 mesmo com msgId repetido no chat 8', async () => {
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
    { msgId: 50, size: 1, encSize: 2, chat: { type: 'channel', id: 7 }, dono: true },
    { msgId: 50, size: 1, encSize: 2, chat: { type: 'channel', id: 8 }, dono: true },
    { msgId: 51, size: 1, encSize: 2, chat: { type: 'channel', id: 7 }, dono: true },
  ];
  const failed = await rollbackUploadedParts(ctx, parts, null);
  assert.deepEqual(deleted, [50], 'grupo do chat 8 deleta uma vez');
  assert.equal(failed.length, 2, 'so as duas partes do grupo falho ficam retidas');
  assert.ok(failed.every((p) => p.chat.id === 7), 'retidas pertencem ao chat 7');
});

test('rollback ponta a ponta com journal: discard correto apos sucesso parcial com msgIds repetidos', async (t) => {
  const dir = tempDir(t, 'tv-hunt-e2e-');
  const journal = new OrphanDeleteJournal(dir);
  const partA = { msgId: 50, size: 1, encSize: 2, chat: { type: 'channel', id: 7 }, dono: true };
  const partB = { msgId: 50, size: 1, encSize: 2, chat: { type: 'channel', id: 8 }, dono: true };
  await journal.record([partA, partB]);
  assert.equal((await journal.load()).length, 2, 'tags distintas por chat coexistem no journal');

  const ctx = {
    log() {},
    storage: {
      async deleteMessages(ids, chat) {
        if (chat && chat.id === 7) throw new Error('telegram-down');
      },
    },
  };
  const failed = await rollbackUploadedParts(ctx, [partA, partB], null);
  // Mirror of put.ts discardJournaledPartsBestEffort filtering:
  const { partTag } = require('../src/index-store');
  const failedTags = new Set(failed.map((p) => partTag(p)));
  const succeeded = [partA, partB].filter((p) => !failedTags.has(partTag(p)));
  await journal.discard(succeeded);
  const remaining = await journal.load();
  assert.equal(remaining.length, 1, 'journal retem so a parte nao deletada');
  assert.equal(remaining[0].chat.id, 7, 'a retida e a do chat 7');
});

test('crash entre upload da parte e journal: checkpoint em disco preserva a parte para resume/reap', async (t) => {
  // Simulates: part uploaded to Telegram, checkpoint saved, process dies
  // before any journal record. The checkpoint on disk is the only witness;
  // a fresh store must reload it intact and stale-drop must journal it.
  const dir = tempDir(t, 'tv-hunt-crash-');
  const store = new UploadCheckpointStore(dir);
  const checkpoint = {
    v: 1,
    reqPath: '/doc.bin',
    totalPlain: 100,
    partSizeMib: 20,
    contentSha256: 'a'.repeat(64),
    fileId: 'file-1',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' },
    ref: { type: 'channel', id: 7 },
    parts: [{ partIndex: 0, msgId: 9001, plainSize: 100, encSize: 128, chat: { type: 'channel', id: 7 } }],
  };
  await store.save(checkpoint);
  // "Crash": fresh instance, same dir, no journal involved yet.
  const reloaded = await new UploadCheckpointStore(dir).load('/doc.bin');
  assert.ok(reloaded, 'checkpoint sobrevive ao crash entre upload e journal');
  assert.deepEqual(reloaded.parts.map((p) => p.msgId), [9001]);
  assert.equal(reloaded.fileId, 'file-1');
});

test('crash entre save do checkpoint e rename: arquivo antigo ou novo integro, nunca rasgado', async (t) => {
  const dir = tempDir(t, 'tv-hunt-crash2-');
  const store = new UploadCheckpointStore(dir);
  const base = {
    v: 1,
    reqPath: '/doc.bin',
    totalPlain: 100,
    partSizeMib: 20,
    contentSha256: 'a'.repeat(64),
    fileId: 'file-1',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' },
    ref: null,
    parts: [{ partIndex: 0, msgId: 9001, plainSize: 100, encSize: 128 }],
  };
  await store.save(base);
  // Stray tmp from a crashed second save must not shadow the good checkpoint.
  const target = store.filePathFor('/doc.bin');
  fs.writeFileSync(`${target}.99999.deadbeef.tmp`, '{"v":1,"truncado', 'utf8');
  const reloaded = await new UploadCheckpointStore(dir).load('/doc.bin');
  assert.ok(reloaded, 'tmp orfao nao pode eclipsar o checkpoint integro');
  assert.deepEqual(reloaded.parts.map((p) => p.msgId), [9001]);
});
