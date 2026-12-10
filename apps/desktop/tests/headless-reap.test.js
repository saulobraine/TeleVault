'use strict';
// P1-2: finalize journaliza órfãos (nunca deleta inline contra snapshot);
// o sweep deleta somente contra a referência remota FRESCA, retém no journal
// o que segue referenciado/falho. TEMP/fakes only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { journalHeadlessOrphans, sweepHeadlessOrphans } = require('../src/cfapi/sync-headless-runtime');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-reap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const referenceJson = {
  app: 'TeleVault', version: 1, rev: 2,
  nodes: [
    { path: '/', type: 'dir' },
    { path: '/doc.bin', type: 'file', size: 9, mtime: 1, fileId: 'new', parts: [{ msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true }], wrappedKey: {} },
  ],
  meta: {},
};

const candidates = [
  { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
  { msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true },
];

test('journalHeadlessOrphans nunca deleta inline; registra no journal em disco', async (t) => {
  const dir = tempDir(t);
  const deleted = [];
  const telegram = { async deleteMessages(ids) { deleted.push(...ids); } };
  void telegram;
  await journalHeadlessOrphans(dir, candidates, () => {});
  assert.deepEqual(deleted, [], 'journalizar jamais deleta');
  const journaled = await new OrphanDeleteJournal(path.join(dir, 'checkpoints')).load();
  assert.deepEqual(journaled.map((p) => p.msgId), [1, 42]);
});

test('sweepHeadlessOrphans deleta só órfã vs referência fresca e retém a viva no journal', async (t) => {
  const dir = tempDir(t);
  const deleted = [];
  const telegram = { async deleteMessages(ids) { deleted.push(...ids); } };
  await journalHeadlessOrphans(dir, candidates, () => {});
  await sweepHeadlessOrphans(telegram, dir, referenceJson, () => {});
  assert.deepEqual(deleted, [1], 'parte ainda referenciada (42) fica retida');
  const journaled = await new OrphanDeleteJournal(path.join(dir, 'checkpoints')).load();
  assert.deepEqual(journaled.map((p) => p.msgId), [42]);
});

test('sweepHeadlessOrphans não engole falha de deleção em silêncio e retém no journal', async (t) => {
  const dir = tempDir(t);
  const logs = [];
  const telegram = { async deleteMessages() { throw new Error('telegram-down'); } };
  await journalHeadlessOrphans(dir, [candidates[0]], () => {});
  await sweepHeadlessOrphans(telegram, dir, referenceJson, (...args) => logs.push(args.join(' ')));
  assert.match(logs.join('\n'), /Não consegui apagar|telegram-down/, 'falha deve ser logada');
  const journaled = await new OrphanDeleteJournal(path.join(dir, 'checkpoints')).load();
  assert.deepEqual(journaled.map((p) => p.msgId), [1], 'falha segue jornalizada para o próximo sweep');
});

test('sweepHeadlessOrphans sem deleteMessages registra retenção em log e não deleta', async (t) => {
  const dir = tempDir(t);
  const logs = [];
  await journalHeadlessOrphans(dir, [candidates[0]], () => {});
  await sweepHeadlessOrphans({}, dir, referenceJson, (...args) => logs.push(args.join(' ')));
  assert.match(logs.join('\n'), /deleteMessages|retidas/, 'ausência da deleção deve ser explícita no log');
  const journaled = await new OrphanDeleteJournal(path.join(dir, 'checkpoints')).load();
  assert.deepEqual(journaled.map((p) => p.msgId), [1]);
});
