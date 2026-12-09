'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ctl = { renameFailFirstCall: false, delayFirstRenameMs: 0, renameCalls: 0 };
const realPromises = fs.promises;
const fakeJournalFs = {
  ...fs,
  promises: {
    ...realPromises,
    rename: async (...args) => {
      ctl.renameCalls++;
      if (ctl.renameCalls === 1 && ctl.renameFailFirstCall) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      if (ctl.renameCalls === 1 && ctl.delayFirstRenameMs) await sleep(ctl.delayFirstRenameMs);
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
  ctl.renameFailFirstCall = false;
  ctl.delayFirstRenameMs = 0;
  ctl.renameCalls = 0;
}

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jwin-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  return { dir, logs, journal: () => new OrphanDeleteJournal(dir, log) };
}

const tagsOf = (parts) => parts.map((part) => part.msgId);

test('rename do principal com EPERM transitório retenta e conclui o record', async (t) => {
  const env = makeEnv(t);
  resetCtl();
  ctl.renameFailFirstCall = true;
  await env.journal().record([{ msgId: 61 }]);
  resetCtl();
  assert.deepEqual(tagsOf(await env.journal().load()), [61], 'a retentativa limitada absorve o EPERM de janela e o record resolve');
  assert.equal(fs.readdirSync(env.dir).some((name) => name.endsWith('.tmp')), false, 'nenhum temporário retido após o sucesso por retry');
});

test('loads durante o voo do rename do principal veem snapshots completos antigo ou novo sem fallback', async (t) => {
  const env = makeEnv(t);
  await env.journal().record([{ msgId: 61 }]);
  resetCtl();
  ctl.delayFirstRenameMs = 150;
  const writePromise = env.journal().record([{ msgId: 62 }]);
  writePromise.catch(() => {});
  const snapshots = new Set();
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    snapshots.add(JSON.stringify(tagsOf(await env.journal().load())));
    await sleep(2);
  }
  await writePromise;
  resetCtl();
  for (const snapshot of snapshots) {
    assert.ok(snapshot === '[61]' || snapshot === '[61,62]', `leitor só vê o principal completo antigo ou novo, nunca rasgado: ${snapshot}`);
  }
  assert.equal(env.logs.some((line) => line.includes('cópia sombra') || line.includes('cópia boa')), false, 'principal íntegro durante todo o voo: nenhum fallback indevido');
  assert.deepEqual(tagsOf(await env.journal().load()), [61, 62]);
});
