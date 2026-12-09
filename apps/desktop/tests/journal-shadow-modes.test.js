'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal.js');

function makeEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jshadow-modes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, journal: new OrphanDeleteJournal(dir) };
}

function permBits(filePath) {
  return fs.statSync(filePath).mode & 0o777;
}

function assertRestrictiveWherePosix(filePath, label) {
  if (process.platform === 'win32') return;
  assert.equal(permBits(filePath), 0o600, `${label} pede 0o600 na criação`);
}

test('sombra nasce com os mesmos modos restritivos do principal, sem janela legível por outros usuários', async (t) => {
  const env = makeEnv(t);
  await env.journal.record([{ msgId: 11, size: 7, encSize: 39 }]);
  assert.equal(permBits(env.journal.shadowFilePath), permBits(env.journal.filePath), 'sombra e principal têm exatamente os mesmos bits de permissão ao nascer');
  assertRestrictiveWherePosix(env.journal.shadowFilePath, 'sombra');
  assertRestrictiveWherePosix(env.journal.filePath, 'principal');
  assert.deepEqual(
    fs.readdirSync(env.dir).sort(),
    ['orphan-deletes.json', 'orphan-deletes.json.shadow'],
    'nenhum temporário visível sobra da escrita atômica',
  );
});

test('regeneração sobre sombra frouxa plantada volta aos modos do principal', async (t) => {
  const env = makeEnv(t);
  await env.journal.record([{ msgId: 11, size: 7, encSize: 39 }]);
  fs.writeFileSync(env.journal.shadowFilePath, Buffer.from([0xff, 0xfe, 0x61]), { mode: 0o644 });
  await env.journal.record([{ msgId: 12, size: 7, encSize: 39 }]);
  assert.equal(permBits(env.journal.shadowFilePath), permBits(env.journal.filePath), 'o rename da regeneração repõe o modo de criação, não herda o afrouxamento plantado');
  assertRestrictiveWherePosix(env.journal.shadowFilePath, 'sombra regenerada');
});
