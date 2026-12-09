'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal.js');

const tagsOf = (parts) => parts.map((part) => part.msgId);
const journalTmpNamesOf = (dir) =>
  fs.readdirSync(dir).filter((name) => name.startsWith('orphan-deletes.json') && name.endsWith('.tmp')).sort();

function plantOrphanTmp(dir, kind, marker) {
  const suffix = kind === 'shadow' ? `.shadow.424242.${marker}.tmp` : `.424242.${marker}.tmp`;
  const name = `orphan-deletes.json${suffix}`;
  fs.writeFileSync(path.join(dir, name), `[${marker}]`);
  return name;
}

test('sweep de boot remove tmp órfãos plantados, preserva principal/sombra e load segue íntegro', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-boot-sweep-'));
  await new OrphanDeleteJournal(dir).record([{ msgId: 11 }, { msgId: 12 }]);
  const mainBefore = fs.readFileSync(path.join(dir, 'orphan-deletes.json'), 'utf8');
  const shadowBefore = fs.readFileSync(path.join(dir, 'orphan-deletes.json.shadow'), 'utf8');

  plantOrphanTmp(dir, 'main', 'aaaa0001');
  plantOrphanTmp(dir, 'main', 'bbbb0002');
  plantOrphanTmp(dir, 'shadow', 'cccc0003');
  // Checkpoint-style tmp (outro dono) não é do journal: o sweep não toca.
  fs.writeFileSync(path.join(dir, 'deadbeefcafe.json.424242.dd11ee22.tmp'), 'checkpoint-tmp');

  const result = await new OrphanDeleteJournal(dir).sweepOrphanTmpFiles();

  assert.deepEqual(journalTmpNamesOf(dir), []);
  assert.equal(result.arquivos, 3);
  assert.ok(result.bytes > 0);
  assert.equal(fs.readFileSync(path.join(dir, 'orphan-deletes.json'), 'utf8'), mainBefore);
  assert.equal(fs.readFileSync(path.join(dir, 'orphan-deletes.json.shadow'), 'utf8'), shadowBefore);
  assert.ok(fs.existsSync(path.join(dir, 'deadbeefcafe.json.424242.dd11ee22.tmp')));
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [11, 12]);
});

test('loop de 50 órfãos de crash plantados não acumula após sweep repetido', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-boot-sweep-loop-'));
  await new OrphanDeleteJournal(dir).record([{ msgId: 7 }]);
  for (let round = 0; round < 50; round++) {
    plantOrphanTmp(dir, round % 2 === 0 ? 'main' : 'shadow', `c000${String(round).padStart(4, '0')}`);
    const result = await new OrphanDeleteJournal(dir).sweepOrphanTmpFiles();
    assert.equal(result.arquivos, 1);
    assert.deepEqual(journalTmpNamesOf(dir), []);
  }
  assert.deepEqual(tagsOf(await new OrphanDeleteJournal(dir).load()), [7]);
});
