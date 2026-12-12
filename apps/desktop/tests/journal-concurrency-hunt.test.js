'use strict';

// Concurrency hunt probes (Marlowe): same-journal writers under adversarial
// interleavings not covered by journal-concurrency/cross-instance suites.
// TEMP + fakes only; never the real profile.
//
// CROSS-PROCESS LOCK (Onda 3 item 3, 2026-12-12): the single-writer premise
// of 2026-12-09 was superseded — two OS processes sharing one journalDir
// interleaved read-modify-write and silently lost up to half the entries
// (probe: 15-18/30 surviving). OrphanDeleteJournal now serializes writers
// cross-process with a wx lockfile (orphan-journal.ts _acquireJournalLock,
// house pattern from IndexStore), bounded wait with named busy error, stale
// takeover at 30s. The probe below is re-enabled and must stay green.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const tagsOf = (parts) => parts.map((p) => p.msgId).sort((a, b) => a - b);

test('ordem de invocacao manda: record(tag) depois discard(tag) termina sem a tag', async (t) => {
  const dir = tempDir(t, 'tv-jhunt-order1-');
  const journal = new OrphanDeleteJournal(dir);
  const part = { msgId: 7001, size: 1, encSize: 1 };
  const [first, second] = await Promise.allSettled([
    journal.record([part]),
    journal.discard([part]),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'fulfilled');
  assert.deepEqual(await journal.load(), [], 'discard invocado depois do record deve vencer');
});

test('ordem de invocacao manda (invertida): discard(tag) depois record(tag) termina com a tag', async (t) => {
  const dir = tempDir(t, 'tv-jhunt-order2-');
  const journal = new OrphanDeleteJournal(dir);
  const part = { msgId: 7002, size: 1, encSize: 1 };
  const [first, second] = await Promise.allSettled([
    journal.discard([part]),
    journal.record([part]),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'fulfilled');
  assert.deepEqual(tagsOf(await journal.load()), [7002], 'record invocado depois do discard deve vencer');
});

test('record concorrente em rajada + discard final drena sem perder quem nao foi descartado', async (t) => {
  const dir = tempDir(t, 'tv-jhunt-burst-');
  const journal = new OrphanDeleteJournal(dir);
  const writes = [];
  for (let msgId = 7100; msgId < 7130; msgId++) {
    writes.push(journal.record([{ msgId, size: 7, encSize: 39 }]));
  }
  const discard = journal.discard([{ msgId: 7115, size: 7, encSize: 39 }, { msgId: 9999, size: 1, encSize: 1 }]);
  const settled = await Promise.allSettled([...writes, discard]);
  assert.ok(settled.every((s) => s.status === 'fulfilled'), 'nenhuma escrita pode rejeitar sob rajada');
  const expected = [];
  for (let msgId = 7100; msgId < 7130; msgId++) if (msgId !== 7115) expected.push(msgId);
  assert.deepEqual(tagsOf(await journal.load()), expected, 'todas menos a descartada, sem perda nem duplicacao');
});

// Cross-process lock (Onda 3 item 3): two OS processes on one journalDir
// serialize via the wx lockfile; busy wait is bounded and named. Pre-lock
// this probe observed 15-18/30 entries surviving (lost updates); with the
// lock it must preserve all 30.
test('dois processos escrevendo no mesmo journal nao perdem entradas silenciosamente', async (t) => {
  const dir = tempDir(t, 'tv-jhunt-xproc-');
  const journalPath = path.join(__dirname, '..', 'src', 'webdav', 'orphan-journal.js');
  const childScript = path.join(dir, 'writer.cjs');
  fs.writeFileSync(childScript, `
    const { OrphanDeleteJournal } = require(${JSON.stringify(journalPath)});
    (async () => {
      const journal = new OrphanDeleteJournal(process.argv[2]);
      const base = Number(process.argv[3]);
      for (let i = 0; i < 15; i++) {
        await journal.record([{ msgId: base + i, size: 1, encSize: 1 }]);
      }
    })().catch((e) => { console.error(e); process.exit(1); });
  `, 'utf8');
  const runChild = (base) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, dir, String(base)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${base} exit ${code}: ${err}`))));
  });
  await Promise.all([runChild(7200), runChild(7300)]);
  const loaded = tagsOf(await new OrphanDeleteJournal(dir).load());
  const expected = [];
  for (let i = 0; i < 15; i++) { expected.push(7200 + i, 7300 + i); }
  expected.sort((a, b) => a - b);
  assert.deepEqual(loaded, expected, 'escritores em dois processos devem preservar as 30 entradas');
});
