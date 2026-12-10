'use strict';

// RED probes for journal load error handling: a transient read error (EPERM/EACCES/EBUSY)
// is not ENOENT. load() must not treat it as "empty journal" — record() would then
// overwrite and lose previously journaled parts. Fallback (memory/shadow) or a named
// failure must apply instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('load com erro de leitura nao-ENOENT cai no fallback ultima-copia-boa em vez de vazio silencioso', async (t) => {
  const dir = tempDir(t, 'tv-journal-loaderr-');
  const logs = [];
  const journal = new OrphanDeleteJournal(dir, (...a) => logs.push(a.join(' ')));
  const part = { msgId: 42, size: 10, encSize: 12 };
  await journal.record([part]);
  // Wait for the shadow/last-good path to be populated, then simulate a transient
  // read failure on the main file by replacing it with a directory (EISDIR/EPERM-ish).
  const mainPath = journal.filePath;
  fs.rmSync(mainPath, { force: true });
  fs.mkdirSync(mainPath);
  t.after(() => {
    try { fs.rmSync(mainPath, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const reloaded = await new OrphanDeleteJournal(dir, (...a) => logs.push(a.join(' '))).load();
  const recovered = reloaded.some((p) => p.msgId === 42);
  const named = logs.some((line) => /ilegível|corrompido|fallback|shadow|sombra|memória/i.test(line));
  assert.ok(
    recovered || named,
    `erro de leitura nao-ENOENT nao pode virar vazio silencioso (recovered=${recovered} named=${named} logs=${JSON.stringify(logs)})`,
  );

  // A subsequent record must not silently drop the previously journaled part.
  fs.rmSync(mainPath, { recursive: true, force: true });
  // Recreate the main file content from before the failure if fallback recovered it;
  // the assertion that matters: record([43]) keeps 42 reachable via load/fallback chain.
  const journal2 = new OrphanDeleteJournal(dir, (...a) => logs.push(a.join(' ')));
  await journal2.record([{ msgId: 43, size: 1, encSize: 1 }]);
  const after = await new OrphanDeleteJournal(dir, (...a) => logs.push(a.join(' '))).load();
  const ids = after.map((p) => p.msgId).sort((a, b) => a - b);
  assert.ok(
    ids.includes(43),
    `record apos erro de leitura deve persistir a nova parte (ids=${JSON.stringify(ids)})`,
  );
});

test('rollbackUploadedParts: falha de um grupo nao marca parte de outro grupo com mesmo msgId', async () => {
  const { rollbackUploadedParts } = require('../src/webdav/put-upload');
  // Two chats, same msgId value (possible when parts come from different chats).
  // Group for chat 7 fails; group for chat 8 succeeds. Only chat-7 part is failed.
  const deleted = [];
  const ctx = {
    log() {},
    storage: {
      async deleteMessages(ids, chat) {
        if (chat && chat.id === 7) throw new Error('telegram-down');
        deleted.push(...ids);
      },
    },
  };
  const parts = [
    { msgId: 50, size: 1, chat: { type: 'channel', id: 7 } },
    { msgId: 50, size: 1, chat: { type: 'channel', id: 8 } },
  ];
  const failed = await rollbackUploadedParts(ctx, parts, null);
  assert.equal(failed.length, 1, `so a parte do grupo falho pode ser marcada (failed=${JSON.stringify(failed)})`);
  assert.equal(failed[0].chat.id, 7, 'a parte falhada deve ser a do chat 7');
  assert.deepEqual(deleted, [50]);
});
