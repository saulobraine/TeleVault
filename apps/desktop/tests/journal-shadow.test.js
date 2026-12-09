'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function enospc() {
  return Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ctl = { renameFailCalls: new Set(), renameDelayCall: -1, renameDelayMs: 0, renameCalls: 0, shadowRenameStarted: false };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    rename: async (...args) => {
      ctl.renameCalls++;
      const callNumber = ctl.renameCalls;
      if (ctl.renameFailCalls.has(callNumber)) throw enospc();
      if (callNumber === 2) ctl.shadowRenameStarted = true;
      if (callNumber === ctl.renameDelayCall) await sleep(ctl.renameDelayMs);
      return realPromises.rename(...args);
    },
  },
};
const orphanJournalPath = require.resolve('../src/webdav/orphan-journal.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && parent.filename === orphanJournalPath && request === 'node:fs') return fakeJournalFs;
  return originalLoad.apply(this, arguments);
};
const { OrphanDeleteJournal } = require(orphanJournalPath);
const { deleteOrphanParts } = require('../src/webdav/orphans.js');

function resetCtl() {
  ctl.renameFailCalls = new Set();
  ctl.renameDelayCall = -1;
  ctl.renameDelayMs = 0;
  ctl.renameCalls = 0;
  ctl.shadowRenameStarted = false;
}

function makeJournal(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jshadow-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  return {
    dir, logs,
    journal: new OrphanDeleteJournal(dir, log),
    freshJournal: () => new OrphanDeleteJournal(dir, log),
    mainFile: path.join(dir, 'orphan-deletes.json'),
  };
}

function tagsOf(parts) {
  return parts.map((part) => part.msgId);
}

test('crash entre renames: principal novo é lido direto sem fallback para a sombra velha', async (t) => {
  const env = makeJournal(t);
  await env.journal.record([{ msgId: 11 }]);
  resetCtl();
  ctl.renameFailCalls = new Set([2]);
  await env.journal.record([{ msgId: 12 }]);
  assert.deepEqual(tagsOf(await env.freshJournal().load()), [11, 12], 'principal pós-rename é a autoridade e está completo');
  assert.equal(env.logs.some((line) => line.includes('usando a cópia sombra')), false, 'principal legível nunca aciona o fallback');
});

test('principal corrompido devolve o último estado bom nomeado em log', async (t) => {
  const env = makeJournal(t);
  await env.journal.record([{ msgId: 11 }]);
  resetCtl();
  ctl.renameFailCalls = new Set([2]);
  await env.journal.record([{ msgId: 12 }]);
  resetCtl();
  fs.writeFileSync(env.mainFile, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x7b]));
  assert.deepEqual(tagsOf(await env.freshJournal().load()), [11, 12], 'a última cópia boa em memória devolve o estado resolvido completo');
  assert.ok(env.logs.some((line) => line.includes('arquivo corrompido')));
  assert.ok(env.logs.some((line) => line.includes('última cópia boa')));
});

test('principal ausente nunca lê a sombra', async (t) => {
  const env = makeJournal(t);
  await env.journal.record([{ msgId: 11 }]);
  fs.rmSync(env.mainFile, { force: true });
  assert.deepEqual(await env.journal.load(), [], 'ausência é o estado vazio legítimo (inclusive pós-esvaziamento), não um convite ao fallback');
  assert.equal(env.logs.some((line) => line.includes('usando a cópia sombra')), false);
});

test('falha só da escrita da sombra não derruba o record nem perde a entrada do principal', async (t) => {
  const env = makeJournal(t);
  resetCtl();
  ctl.renameFailCalls = new Set([2]);
  await env.journal.record([{ msgId: 21 }]);
  assert.deepEqual(tagsOf(await env.journal.load()), [21], 'principal gravado vale por inteiro mesmo sem a sombra');
  assert.ok(env.logs.some((line) => line.includes('sombra')), 'falha da sombra é nomeada no caminho');
});

test('principal e sombra corrompidos juntos voltam ao vazio fail-closed de hoje', async (t) => {
  const env = makeJournal(t);
  await env.journal.record([{ msgId: 31 }]);
  fs.writeFileSync(env.mainFile, 'lixo{');
  const shadowFile = path.join(env.dir, 'orphan-deletes.json.shadow');
  if (fs.existsSync(shadowFile)) fs.writeFileSync(shadowFile, 'lixo{');
  OrphanDeleteJournal.lastGoodPayloads.delete(path.resolve(env.mainFile));
  assert.deepEqual(await env.journal.load(), [], 'após restart e com as duas cópias em disco ilegíveis, nada é autorizado: [] como hoje');
});

test('escrita perdida era um discard: a tag ressuscitada pela sombra só re-tenta a órfã já deletada', async (t) => {
  const env = makeJournal(t);
  const part41 = { msgId: 41, size: 7, encSize: 39, chat: { type: 'channel', id: 7 }, dono: true };
  const part42 = { msgId: 42, size: 7, encSize: 39, chat: { type: 'channel', id: 7 }, dono: true };
  await env.journal.record([part41, part42]);
  resetCtl();
  ctl.renameFailCalls = new Set([2]);
  await env.journal.discard([part42]);
  resetCtl();
  fs.writeFileSync(env.mainFile, 'lixo{');
  assert.deepEqual(tagsOf(await env.freshJournal().load()), [41], 'em processo, a cópia em memória já reflete o discard');
  OrphanDeleteJournal.lastGoodPayloads.delete(path.resolve(env.mainFile));
  const loaded = await env.freshJournal().load();
  assert.deepEqual(tagsOf(loaded), [41, 42], 'após restart (memória limpa), a sombra em disco ressuscita só a própria tag, uma escrita atrás');
  const deleteCalls = [];
  const storage = {
    async deleteMessages(ids, ref) { deleteCalls.push({ ids: [...ids], ref }); },
  };
  const index = { usedTags: () => new Set() };
  const failedParts = await deleteOrphanParts(storage, index, env.journal.corruptionLog ?? (() => {}), loaded);
  assert.deepEqual(failedParts, []);
  assert.deepEqual(deleteCalls, [{ ids: [41, 42], ref: { type: 'channel', id: 7 } }], 'nenhum alvo novo é criado: só as tags já jornalizadas são re-tentadas');
  await env.journal.discard(loaded);
  assert.deepEqual(await env.journal.load(), []);
});

test('load concorrente durante a escrita da sombra resolve snapshots válidos sem lançar', async (t) => {
  const env = makeJournal(t);
  await env.journal.record([{ msgId: 51 }]);
  resetCtl();
  ctl.renameDelayCall = 2;
  ctl.renameDelayMs = 120;
  const writePromise = env.journal.record([{ msgId: 52 }]);
  writePromise.catch(() => {});
  for (let attempt = 0; attempt < 400 && !ctl.shadowRenameStarted; attempt++) {
    await sleep(5);
  }
  assert.ok(ctl.shadowRenameStarted, 'a escrita da sombra precisa começar para o cenário valer');
  const snapshots = [];
  for (let i = 0; i < 10; i++) {
    snapshots.push(tagsOf(await env.freshJournal().load()));
  }
  await writePromise;
  for (const snapshot of snapshots) {
    assert.ok(
      JSON.stringify(snapshot) === '[51]' || JSON.stringify(snapshot) === '[51,52]',
      `leitor só vê snapshots completos, nunca arquivo rasgado: ${JSON.stringify(snapshot)}`,
    );
  }
  assert.deepEqual(tagsOf(await env.journal.load()), [51, 52]);
});
