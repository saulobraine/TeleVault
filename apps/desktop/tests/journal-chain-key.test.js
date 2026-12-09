'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ctl = { readDelayMs: 0, renameDelayCall: -1, renameDelayMs: 0, renameCalls: 0 };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    readFile: async (...args) => {
      if (ctl.readDelayMs) await sleep(ctl.readDelayMs);
      return realPromises.readFile(...args);
    },
    rename: async (...args) => {
      ctl.renameCalls++;
      if (ctl.renameCalls === ctl.renameDelayCall) await sleep(ctl.renameDelayMs);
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
  ctl.renameCalls = 0;
}

function tagsOf(parts) {
  return parts.map((part) => part.msgId).sort((a, b) => a - b);
}

test('grafias relativa e absoluta do mesmo journal disputam a mesma cadeia em vez de perder entradas', async (t) => {
  const base = fs.mkdtempSync(path.join(process.cwd(), '.tmp-jkey-'));
  t.after(() => { resetCtl(); fs.rmSync(base, { recursive: true, force: true }); });
  const absoluteDir = path.join(base, 'checkpoints');
  const relativeDir = `.${path.sep}${path.relative(process.cwd(), absoluteDir)}`;
  resetCtl();
  ctl.readDelayMs = 25;
  const settled = await Promise.allSettled([
    new OrphanDeleteJournal(absoluteDir).record([{ msgId: 701 }]),
    new OrphanDeleteJournal(relativeDir).record([{ msgId: 702 }]),
  ]);
  assert.deepEqual(settled.map((entry) => entry.status), ['fulfilled', 'fulfilled']);
  resetCtl();
  assert.deepEqual(
    tagsOf(await new OrphanDeleteJournal(absoluteDir).load()),
    [701, 702],
    'relativa (com ./) e absoluta são o mesmo arquivo: a chave resolvida serializa as duas escritas',
  );
  assert.equal(OrphanDeleteJournal.writeChains.size, 0);
});

test('caminhos realmente distintos seguem cadeias independentes', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jkey-distinct-'));
  t.after(() => { resetCtl(); fs.rmSync(base, { recursive: true, force: true }); });
  const dirA = path.join(base, 'a');
  const dirB = path.join(base, 'b');
  resetCtl();
  ctl.renameDelayCall = 1;
  ctl.renameDelayMs = 150;
  const settleOrder = [];
  const track = (label, promise) => promise.then(() => { settleOrder.push(label); });
  const first = track('A', new OrphanDeleteJournal(dirA).record([{ msgId: 801 }]));
  await sleep(20);
  const second = track('B', new OrphanDeleteJournal(dirB).record([{ msgId: 802 }]));
  await Promise.all([first, second]);
  assert.deepEqual(settleOrder, ['B', 'A'], 'o rename atrasado de A não bloqueia o caminho distinto B');
  resetCtl();
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dirA).load()), [801]);
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dirB).load()), [802]);
  assert.equal(OrphanDeleteJournal.writeChains.size, 0);
});
