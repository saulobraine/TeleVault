'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav/server.js');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal.js');

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-corrupt-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tmpDir = path.join(dir, 'tmp');
  const checkpointDir = path.join(dir, 'checkpoints');
  fs.mkdirSync(checkpointDir, { recursive: true });
  const logs = [];
  const deleteCalls = [];
  const server = new DriveServer({
    index: { usedTags: () => new Set() },
    storage: {
      async deleteMessages(ids, ref) {
        deleteCalls.push({ ids: [...ids], ref: ref ?? null });
      },
    },
    tmpDir,
    checkpointDir,
    log: (...args) => logs.push(args.join(' ')),
  });
  const journalFile = path.join(checkpointDir, 'orphan-deletes.json');
  const journal = new OrphanDeleteJournal(checkpointDir, (...args) => logs.push(args.join(' ')));
  return { dir, checkpointDir, journalFile, journal, server, logs, deleteCalls };
}

const VALID_11 = { msgId: 11, size: 7, encSize: 39, chat: { type: 'channel', id: 7 }, dono: true };

test('journal truncado no fim é tratado como vazio nomeado em log, não apaga nada e volta a aceitar record', async (t) => {
  const env = makeEnv(t);
  fs.writeFileSync(env.journalFile, '[{"msgId":11,"size":7,"encSize":39,"chat":{"type":"channel","id":7},"dono":true},{"msgId":12,"size":7');
  assert.deepEqual(await env.journal.load(), [], 'arquivo truncado não lança nem autoriza delete');
  await env.server.sweepOrphanDeletes();
  assert.deepEqual(env.deleteCalls, [], 'varredura não apaga a partir de journal ilegível');
  assert.ok(env.logs.some((line) => line.includes('corrompido')), 'corrupção nomeada em log em vez de falha seca de varredura');
  await env.journal.record([{ msgId: 13 }]);
  assert.deepEqual((await env.journal.load()).map((part) => part.msgId), [13], 'journal se cura: o próximo record sobrescreve o arquivo corrompido');
});

test('journal com bytes inválidos não trava o boot nem entra em loop de erro na varredura', async (t) => {
  const env = makeEnv(t);
  fs.writeFileSync(env.journalFile, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x7b, 0x22, 0x80]));
  assert.deepEqual(await env.journal.load(), []);
  await env.server.sweepOrphanDeletes();
  assert.deepEqual(env.deleteCalls, []);
  assert.ok(env.logs.some((line) => line.includes('corrompido')), 'resíduo nomeado em log');
});

test('entradas com chat malformado são ignoradas nomeadas em vez de virarem órfãs fantasma com ref nula', async (t) => {
  const env = makeEnv(t);
  const entries = [
    VALID_11,
    { msgId: 12, chat: 'lixo' },
    { msgId: '13' },
    { msgId: 14, chat: { type: 7 }, dono: true },
    { foo: 1 },
    { msgId: 15, size: 'grande' },
  ];
  fs.writeFileSync(env.journalFile, JSON.stringify(entries));
  const loaded = await env.journal.load();
  assert.deepEqual(loaded.map((part) => part.msgId), [11, 15], 'chat malformado não vira parte sem chat pronta para delete com ref nula');
  await env.server.sweepOrphanDeletes();
  assert.deepEqual(env.deleteCalls, [
    { ids: [11], ref: { type: 'channel', id: 7 } },
    { ids: [15], ref: null },
  ]);
  assert.ok(env.logs.some((line) => line.includes('inválida')), 'entradas ignoradas são nomeadas em log');
});

test('journal que referencia parte já deletada é idempotente na segunda varredura', async (t) => {
  const env = makeEnv(t);
  fs.writeFileSync(env.journalFile, JSON.stringify([{ ...VALID_11, msgId: 21 }]));
  await env.server.sweepOrphanDeletes();
  await env.server.sweepOrphanDeletes();
  assert.equal(env.deleteCalls.length, 1, 'delete confirmado uma vez sai do journal; a segunda varredura não repete');
  assert.deepEqual(await env.journal.load(), []);
});
