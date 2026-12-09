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

const ctl = { renameFailCalls: new Set(), renameDelayCall: -1, renameDelayMs: 0, renameCalls: 0, shadowRenameStarted: false, onRenameCall: null };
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
      if (ctl.onRenameCall) ctl.onRenameCall(callNumber);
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
  ctl.renameFailCalls = new Set();
  ctl.renameDelayCall = -1;
  ctl.renameDelayMs = 0;
  ctl.renameCalls = 0;
  ctl.shadowRenameStarted = false;
  ctl.onRenameCall = null;
}

async function waitForShadowRenameStart() {
  for (let attempt = 0; attempt < 400 && !ctl.shadowRenameStarted; attempt++) {
    await sleep(5);
  }
  assert.ok(ctl.shadowRenameStarted, 'a escrita da sombra precisa começar para o cenário valer');
}

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jshadow-conc-'));
  t.after(() => { resetCtl(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  return {
    dir, logs,
    journal: () => new OrphanDeleteJournal(dir, log),
    mainFile: path.join(dir, 'orphan-deletes.json'),
    corruptMain() {
      const garbagePath = path.join(dir, 'orphan-deletes.json.garbage-tmp');
      fs.writeFileSync(garbagePath, 'lixo{');
      fs.renameSync(garbagePath, path.join(dir, 'orphan-deletes.json'));
    },
  };
}

function tagsOf(parts) {
  return parts.map((part) => part.msgId);
}

test('sombra falhando em records resolvidos seguidos não afasta o fallback do último estado resolvido', async (t) => {
  const env = makeEnv(t);
  await env.journal().record([{ msgId: 701 }]);
  for (const msgId of [702, 703]) {
    resetCtl();
    ctl.renameFailCalls = new Set([2]);
    await env.journal().record([{ msgId }]);
  }
  resetCtl();
  env.corruptMain();
  assert.deepEqual(
    tagsOf(await env.journal().load()),
    [701, 702, 703],
    'fallback devolve o último estado que resolveu ao chamador, mesmo com a sombra atrasada em disco',
  );
  assert.ok(env.logs.some((line) => line.includes('sombra do journal')));
});

test('discard com a sombra em voo devolve um dos dois estados consistentes e nunca cria alvo novo', async (t) => {
  const env = makeEnv(t);
  await env.journal().record([{ msgId: 801 }, { msgId: 802 }]);
  resetCtl();
  ctl.renameDelayCall = 2;
  ctl.renameDelayMs = 150;
  const discardPromise = env.journal().discard([{ msgId: 802 }]);
  ctl.onRenameCall = (callNumber) => { if (callNumber === 2) env.corruptMain(); };
  await waitForShadowRenameStart();
  const during = tagsOf(await env.journal().load());
  assert.ok(
    JSON.stringify(during) === '[801,802]' || JSON.stringify(during) === '[801]',
    `estado devolvido é pré ou pós-discard, nunca rasgado: ${JSON.stringify(during)}`,
  );
  await discardPromise;
  resetCtl();
  await env.journal().record([{ msgId: 803 }]);
  assert.deepEqual(tagsOf(await env.journal().load()), [801, 803], '802 não retorna depois que o discard e a cura terminam');
});

test('load durante a escrita da sombra resolve snapshots válidos do principal sem fallback', async (t) => {
  const env = makeEnv(t);
  await env.journal().record([{ msgId: 901 }]);
  resetCtl();
  ctl.renameDelayCall = 2;
  ctl.renameDelayMs = 120;
  const writePromise = env.journal().record([{ msgId: 902 }]);
  writePromise.catch(() => {});
  await waitForShadowRenameStart();
  const snapshots = [];
  for (let i = 0; i < 8; i++) {
    snapshots.push(tagsOf(await env.journal().load()));
  }
  await writePromise;
  for (const snapshot of snapshots) {
    assert.ok(
      JSON.stringify(snapshot) === '[901]' || JSON.stringify(snapshot) === '[901,902]',
      `snapshot completo, nunca rasgado: ${JSON.stringify(snapshot)}`,
    );
  }
  assert.equal(env.logs.some((line) => line.includes('cópia sombra')), false, 'principal íntegro nunca aciona fallback durante a escrita da sombra');
  assert.deepEqual(tagsOf(await env.journal().load()), [901, 902]);
});
