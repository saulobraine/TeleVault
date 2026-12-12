'use strict';
// Dedicated coverage for the cross-process lock paths that were only
// exercised implicitly: named busy timeout (OrphanJournalLockBusyError)
// and stale takeover. Lock windows are injected short via the constructor
// options (production defaults 5s/30s unchanged in orphan-journal.ts).
// TEMP only; the "holder" is a raw lockfile fixture, no real process held.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OrphanDeleteJournal, OrphanJournalLockBusyError } = require('../src/webdav/orphan-journal');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lockPathOf(dir) {
  return path.join(dir, 'orphan-deletes.json.lock');
}

function holdLock(dir, ageMs) {
  const token = `424242:${crypto.randomUUID()}:${Date.now() - ageMs}`;
  fs.writeFileSync(lockPathOf(dir), token, { encoding: 'utf8', flag: 'wx' });
  return token;
}

test('lock ocupado por outro processo: rejeita nomeado no teto injetado, sem escrever', async (t) => {
  const dir = tempDir(t);
  const holder = holdLock(dir, 0);
  const journal = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 300, lockStaleMs: 30000 });
  const startedAt = Date.now();
  await assert.rejects(
    () => journal.record([{ msgId: 8801, size: 1, encSize: 1 }]),
    (err) => {
      assert.ok(err instanceof OrphanJournalLockBusyError, `tipo inesperado: ${err}`);
      assert.equal(err.code, 'orphan-journal-lock-busy');
      assert.match(err.message, /orphan-deletes\.json\.lock/);
      assert.match(err.message, /300ms/);
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 300 && elapsed < 3000, `teto respeitado sem espera real de 5s: ${elapsed}ms`);
  // Nenhuma escrita aconteceu e o lock do outro processo segue intacto.
  assert.deepEqual(await journal.load(), []);
  assert.equal(fs.readFileSync(lockPathOf(dir), 'utf8'), holder);
});

test('lock stale envelhecido e assumido: record conclui e relibera o lock', async (t) => {
  const dir = tempDir(t);
  holdLock(dir, 60_000); // token de 60s: além do stale injetado de 1s
  const journal = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 2000, lockStaleMs: 1000 });
  await journal.record([{ msgId: 8802, size: 1, encSize: 1 }]);
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [8802]);
  assert.equal(fs.existsSync(lockPathOf(dir)), false, 'lock liberado ao fim da operação');
});

test('lock fresco (dentro do stale) NAO e assumido: continua busy nomeado', async (t) => {
  const dir = tempDir(t);
  holdLock(dir, 10); // 10ms de idade << stale injetado de 30s
  const journal = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 250, lockStaleMs: 30000 });
  await assert.rejects(
    () => journal.discard([{ msgId: 8803, size: 1, encSize: 1 }]),
    (err) => err.code === 'orphan-journal-lock-busy',
  );
});
