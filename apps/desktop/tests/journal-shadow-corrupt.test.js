'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal.js');

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jshadow-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const journal = new OrphanDeleteJournal(dir, log);
  return {
    dir, logs, journal,
    mainFile: journal.filePath,
    shadowFile: journal.shadowFilePath,
    clearMemory() { OrphanDeleteJournal.lastGoodPayloads.delete(path.resolve(journal.filePath)); },
    corruptMain() { fs.writeFileSync(journal.filePath, 'lixo{'); },
  };
}

const entry = (msgId) => ({ msgId, size: 7, encSize: 39 });
const tagsOf = (parts) => parts.map((part) => part.msgId);

test('sombra corrompida com principal íntegro: leitura usa o principal e a próxima escrita regenera a sombra', async (t) => {
  const env = makeEnv(t);
  await env.journal.record([entry(11)]);
  fs.writeFileSync(env.shadowFile, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x7b]));
  env.logs.length = 0;
  assert.deepEqual(tagsOf(await env.journal.load()), [11], 'principal íntegro governa a leitura');
  assert.equal(env.logs.some((line) => line.includes('sombra')), false, 'a sombra só é lida no fallback: corrupção dela é silenciosa enquanto o principal vale');
  await env.journal.record([entry(12)]);
  env.clearMemory();
  env.corruptMain();
  assert.deepEqual(tagsOf(await env.journal.load()), [11, 12], 'a escrita seguinte regenerou a sombra boa');
});

test('sombra mais nova que o principal é ignorada: o loader nunca prefere a sombra a um principal legível', async (t) => {
  const env = makeEnv(t);
  await env.journal.record([entry(11)]);
  fs.writeFileSync(env.shadowFile, JSON.stringify([entry(11), entry(12)]));
  assert.deepEqual(tagsOf(await env.journal.load()), [11], 'principal legível governa; a tag só presente na sombra não materializa');
  await env.journal.record([entry(13)]);
  assert.deepEqual(tagsOf(await env.journal.load()), [11, 13]);
  env.clearMemory();
  env.corruptMain();
  assert.deepEqual(tagsOf(await env.journal.load()), [11, 13], 'a escrita seguinte sobrescreveu a sombra adiantada: 12 nunca existiu para o journal');
});

test('principal vazio conta como presente-e-corrompido: fallback vale, ao contrário do ausente', async (t) => {
  const env = makeEnv(t);
  await env.journal.record([entry(11)]);
  fs.writeFileSync(env.mainFile, Buffer.alloc(0));
  assert.deepEqual(tagsOf(await env.journal.load()), [11], '0 bytes é ilegível presente: fallback aciona');
  assert.ok(env.logs.some((line) => line.includes('arquivo corrompido')));
  env.clearMemory();
  assert.deepEqual(tagsOf(await env.journal.load()), [11], 'sem memória (restart), a sombra em disco sustenta o fallback');
  assert.ok(env.logs.some((line) => line.includes('usando a cópia sombra')));
  await env.journal.record([entry(12)]);
  fs.rmSync(env.mainFile, { force: true });
  assert.deepEqual(await env.journal.load(), [], 'ausente é o estado vazio legítimo: nem memória nem sombra são consultadas');
});
