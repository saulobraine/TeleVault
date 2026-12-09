'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { reapHeadlessParts } = require('../src/cfapi/sync-headless-runtime');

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

test('reapHeadlessParts apaga só candidatas não referenciadas pela referência', async (t) => {
  const deleted = [];
  const telegram = { async deleteMessages(ids) { deleted.push(...ids); } };
  await reapHeadlessParts(telegram, tempDir(t), referenceJson, [
    { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
    { msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true },
  ], () => {});
  assert.deepEqual(deleted, [1], 'parte ainda referenciada (42) fica retida');
});

test('reapHeadlessParts não engole falha de deleção em silêncio', async (t) => {
  const logs = [];
  const telegram = { async deleteMessages() { throw new Error('telegram-down'); } };
  await reapHeadlessParts(telegram, tempDir(t), referenceJson, [
    { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
  ], (...args) => logs.push(args.join(' ')));
  assert.match(logs.join('\n'), /Não consegui apagar|telegram-down/, 'falha deve ser logada');
});

test('reapHeadlessParts sem deleteMessages registra retenção em log', async (t) => {
  const logs = [];
  await reapHeadlessParts({}, tempDir(t), referenceJson, [
    { msgId: 1, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
  ], (...args) => logs.push(args.join(' ')));
  assert.match(logs.join('\n'), /deleteMessages|retidas/, 'ausência da deleção deve ser explícita no log');
});