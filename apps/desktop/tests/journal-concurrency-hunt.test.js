'use strict';

// Concurrency hunt probes (Marlowe): same-journal writers under adversarial
// interleavings not covered by journal-concurrency/cross-instance suites.
// TEMP + fakes only; never the real profile.
//
// SINGLE-WRITER PREMISE (Maestro decision, 2026-12-09, aligned with the P1
// threat model): one writer process per checkpoint-dir. Default dirs do not
// collide (app: <dataDir>/temp/checkpoints; CLI: <dataDir>/upload-checkpoints);
// a collision needs an explicit --checkpoint-dir shared by two instances,
// which is outside the accepted model. The writers serialize in-process via
// the static chain keyed by resolved path. If two legitimate writers per
// directory ever become a requirement, a cross-process lockfile is a
// prerequisite — the skipped probe below proves the loss without one.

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

// KNOWN LIMITATION (proven 2026-12-09, pending Maestro decision): the journal
// serializes writers only inside one process (static chain keyed by resolved
// path). Two OS processes sharing one journalDir interleave read-modify-write
// and silently lose updates (probe observed 18/30 entries surviving). Default
// dirs do not collide (app: <dataDir>/temp/checkpoints, CLI:
// <dataDir>/upload-checkpoints), so this needs an explicit --checkpoint-dir or
// two instances on the same dir. Fix = cross-process lockfile; not shipped
// unreviewed in this wave. Re-enable this test when a lock lands.
test.skip('dois processos escrevendo no mesmo journal nao perdem entradas silenciosamente', async (t) => {
  // Cross-process probe: the in-process chain cannot serialize two OS processes,
  // so read-modify-write can interleave. Each record() re-reads before writing,
  // which usually preserves both sides; a lost update here is RED by design and
  // the finding goes to the Maestro (fix would be a file lock).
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
