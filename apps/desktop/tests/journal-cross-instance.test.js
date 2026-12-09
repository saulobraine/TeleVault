'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ctl = { readDelayMs: 0 };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    readFile: async (...args) => {
      if (ctl.readDelayMs) await sleep(ctl.readDelayMs);
      return realPromises.readFile(...args);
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

function tagsOf(parts) {
  return parts.map((part) => part.msgId);
}

test('três instâncias por grafias diferentes serializam 60 records concorrentes sem perder entradas', async (t) => {
  const base = fs.mkdtempSync(path.join(process.cwd(), '.tmp-jinst-'));
  t.after(() => { ctl.readDelayMs = 0; fs.rmSync(base, { recursive: true, force: true }); });
  const absoluteDir = path.join(base, 'checkpoints');
  const relativeDir = `.${path.sep}${path.relative(process.cwd(), absoluteDir)}`;
  const detourDir = `${path.relative(process.cwd(), path.join(absoluteDir, 'sub'))}${path.sep}..`;
  const instances = [
    new OrphanDeleteJournal(absoluteDir),
    new OrphanDeleteJournal(relativeDir),
    new OrphanDeleteJournal(detourDir),
  ];
  const expectedOrder = [];
  const writes = [];
  ctl.readDelayMs = 25;
  for (let index = 1; index <= 60; index++) {
    const msgId = 900 + index;
    expectedOrder.push(msgId);
    writes.push(instances[index % 3].record([{ msgId, size: 7, encSize: 39, chat: { type: 'channel', id: 7 }, dono: true }]));
  }
  const settled = await Promise.allSettled(writes);
  ctl.readDelayMs = 0;
  assert.deepEqual(settled.map((entry) => entry.status), Array(60).fill('fulfilled'), 'nenhum record rejeita sob concorrência entre grafias');
  assert.deepEqual(
    tagsOf(await instances[0].load()),
    expectedOrder,
    'ordem final é a ordem de invocação serializada: nenhuma escrita sobrescreveu outra em silêncio',
  );
  const mainParsed = JSON.parse(fs.readFileSync(instances[0].filePath, 'utf8'));
  const shadowParsed = JSON.parse(fs.readFileSync(instances[0].shadowFilePath, 'utf8'));
  assert.equal(mainParsed.length, 60, 'principal parseia íntegro com as 60 entradas');
  assert.deepEqual(shadowParsed, mainParsed, 'sombra em disco bate com o principal ao final');
  fs.writeFileSync(instances[0].filePath, 'lixo{');
  assert.deepEqual(tagsOf(await instances[0].load()), expectedOrder, 'fallback devolve as mesmas 60 pela cópia boa');
  assert.equal(OrphanDeleteJournal.writeChains.size, 0);
});
