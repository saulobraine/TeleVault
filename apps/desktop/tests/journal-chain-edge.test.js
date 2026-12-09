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

const ctl = { renameDelayCall: -1, renameDelayMs: 0, renameFailCalls: new Set(), renameCalls: 0 };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    rename: async (...args) => {
      ctl.renameCalls++;
      const callNumber = ctl.renameCalls;
      if (ctl.renameFailCalls.has(callNumber)) throw enospc();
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

function resetCtl() {
  ctl.renameDelayCall = -1;
  ctl.renameDelayMs = 0;
  ctl.renameFailCalls = new Set();
  ctl.renameCalls = 0;
}

function tagsOf(parts) {
  return parts.map((part) => part.msgId);
}

test('escritor falhando três vezes seguidas entrega a própria rejeição em ordem e o quinto drena com o disco de volta', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jchain-a-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  resetCtl();
  ctl.renameFailCalls = new Set([1, 2, 3]);
  ctl.renameDelayCall = 1;
  ctl.renameDelayMs = 60;
  const settleOrder = [];
  const track = (label, promise) => promise.then(
    () => { settleOrder.push(`${label}:ok`); },
    (err) => { settleOrder.push(`${label}:${err.code}`); },
  );
  const firstWriter = new OrphanDeleteJournal(dir);
  await Promise.all([
    track('w1a', firstWriter.record([{ msgId: 401 }])),
    track('w1b', firstWriter.record([{ msgId: 402 }])),
    track('w1c', firstWriter.record([{ msgId: 403 }])),
    track('w2', new OrphanDeleteJournal(dir).record([{ msgId: 404 }])),
    track('w3', new OrphanDeleteJournal(dir).record([{ msgId: 405 }])),
  ]);
  assert.deepEqual(settleOrder, ['w1a:ENOSPC', 'w1b:ENOSPC', 'w1c:ENOSPC', 'w2:ok', 'w3:ok'], 'fila não trava nem reordena sob falha reiterada');
  resetCtl();
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [404, 405], 'só os vencedores ficam; os perdedores já foram nomeados nas próprias rejeições');
  assert.equal(OrphanDeleteJournal.writeChains.size, 0);
});

test('discard concorrente com record da mesma tag termina no estado do escritor posterior', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jchain-b-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  resetCtl();
  await Promise.all([
    new OrphanDeleteJournal(dir).discard([{ msgId: 501 }]),
    new OrphanDeleteJournal(dir).record([{ msgId: 501 }]),
  ]);
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [501], 'record invocado depois do discard: tag presente e arquivo legível');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jchain-b2-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  await Promise.all([
    new OrphanDeleteJournal(dir2).record([{ msgId: 501 }]),
    new OrphanDeleteJournal(dir2).discard([{ msgId: 501 }]),
  ]);
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir2).load()), [], 'discard invocado depois do record: tag ausente e arquivo legível');
  assert.equal(OrphanDeleteJournal.writeChains.size, 0);
});

test('mapa de cadeias não vaza entradas por filePath depois que todas as filas drenam', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jchain-c-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirs = [];
  const operations = [];
  for (let index = 0; index < 30; index++) {
    const dir = path.join(base, `d${index}`);
    dirs.push(dir);
    operations.push(new OrphanDeleteJournal(dir).record([{ msgId: 600 + index }]));
    operations.push(new OrphanDeleteJournal(dir).discard([{ msgId: 600 + index }]));
  }
  await Promise.allSettled(operations);
  await sleep(50);
  assert.equal(OrphanDeleteJournal.writeChains.size, 0, 'nenhuma cadeia residual por caminho distinto');
  await new OrphanDeleteJournal(dirs[0]).record([{ msgId: 999 }]);
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dirs[0]).load()), [999], 'caminho drenado volta a operar normalmente');
});
