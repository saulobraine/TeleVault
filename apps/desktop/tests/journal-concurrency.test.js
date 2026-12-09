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

const ctl = { readDelayMs: 0, renameDelayCall: -1, renameDelayMs: 0, renameFailCalls: new Set(), readCalls: 0, renameCalls: 0 };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    readFile: async (...args) => {
      ctl.readCalls++;
      if (ctl.readDelayMs) await sleep(ctl.readDelayMs);
      return realPromises.readFile(...args);
    },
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
  ctl.readDelayMs = 0;
  ctl.renameDelayCall = -1;
  ctl.renameDelayMs = 0;
  ctl.renameFailCalls = new Set();
  ctl.readCalls = 0;
  ctl.renameCalls = 0;
}

function tagsOf(parts) {
  return parts.map((part) => part.msgId).sort((a, b) => a - b);
}

test('dois record concorrentes com tags distintas não perdem nenhuma entrada', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jconc-a-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  resetCtl();
  ctl.readDelayMs = 25;
  const writers = [];
  for (let msgId = 1; msgId <= 10; msgId++) {
    writers.push(new OrphanDeleteJournal(dir).record([{ msgId }]));
  }
  const settled = await Promise.allSettled(writers);
  assert.deepEqual(settled.map((entry) => entry.status), Array(10).fill('fulfilled'));
  resetCtl();
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'read-modify-write entre escritores não pode perder entradas');
});

test('discard com rename atrasado não apaga o record concorrente que terminou antes dele', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jconc-b-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new OrphanDeleteJournal(dir).record([{ msgId: 99 }]);
  resetCtl();
  ctl.renameDelayCall = 1;
  ctl.renameDelayMs = 150;
  const discardPromise = new OrphanDeleteJournal(dir).discard([{ msgId: 99 }]);
  await sleep(30);
  const recordPromise = new OrphanDeleteJournal(dir).record([{ msgId: 98 }]);
  await Promise.all([discardPromise, recordPromise]);
  resetCtl();
  assert.deepEqual(
    tagsOf(await new OrphanDeleteJournal(dir).load()),
    [98],
    'o snapshot antigo do discard não pode sobrescrever o record mais novo',
  );
});

test('três escritores com rename falhando no meio nomeiam o perdedor e o arquivo final fica completo para os vencedores', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jconc-c-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  resetCtl();
  ctl.readDelayMs = 15;
  ctl.renameFailCalls = new Set([3]); // renames: w1 principal+sombra (1,2), w2 principal (3) falha, sombra pulada; w3 (4,5)
  const settled = await Promise.allSettled([
    new OrphanDeleteJournal(dir).record([{ msgId: 201 }]),
    new OrphanDeleteJournal(dir).record([{ msgId: 202 }]),
    new OrphanDeleteJournal(dir).record([{ msgId: 203 }]),
  ]);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected', 'quem perde o rename nomeia a falha para o chamador');
  assert.equal(settled[1].reason.code, 'ENOSPC');
  assert.equal(settled[2].status, 'fulfilled', 'a cadeia continua após a falha de um escritor');
  resetCtl();
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [201, 203], 'vencedores completos e arquivo legível');
});
