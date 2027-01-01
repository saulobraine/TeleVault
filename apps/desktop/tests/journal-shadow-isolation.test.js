'use strict';
// P2 (Watchtower): dois journals no mesmo diretório (comum e pendência de
// publicação) não podem compartilhar sombra nem ignorar o próprio nome na
// varredura de temporários. Sem isso, gravar/esvaziar um sobrescreve ou apaga
// a sombra do outro e a recuperação de corrupção mistura as listas de partes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

const PENDING = { fileName: 'orphan-deletes-pending.json' };
const PART_COMMON = { msgId: 11, size: 5, chat: { type: 'channel', id: 7 }, dono: true };
const PART_PENDING = { msgId: 22, size: 5, chat: { type: 'channel', id: 7 }, dono: true };

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-jshadow-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('gravar e esvaziar o journal de pendencia nao toca a sombra do journal comum (e vice-versa)', async (t) => {
  const dir = makeDir(t);
  const common = new OrphanDeleteJournal(dir);
  const pending = new OrphanDeleteJournal(dir, null, PENDING);
  const commonShadow = path.join(dir, 'orphan-deletes.json.shadow');
  const pendingShadow = path.join(dir, 'orphan-deletes-pending.json.shadow');

  assert.equal(pending.shadowFilePath, pendingShadow, 'sombra do journal de pendência deriva do próprio filePath');
  assert.equal(common.shadowFilePath, commonShadow, 'sombra do journal comum inalterada');

  await common.record([PART_COMMON]);
  await pending.record([PART_PENDING]);

  assert.deepEqual(JSON.parse(fs.readFileSync(commonShadow, 'utf8')).map((p) => p.msgId), [11], 'sombra comum só tem a parte do journal comum');
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingShadow, 'utf8')).map((p) => p.msgId), [22], 'sombra de pendência só tem a parte de pendência');

  // Esvaziar a pendência não pode apagar a sombra do journal comum.
  await pending.discard([PART_PENDING]);
  assert.equal(fs.existsSync(commonShadow), true, 'esvaziar a pendência preserva a sombra do journal comum');
  assert.equal(fs.existsSync(pendingShadow), false, 'sombra da pendência sai junto com o journal vazio');
  assert.deepEqual((await common.load()).map((p) => p.msgId), [11], 'journal comum continua legível');

  // E esvaziar o comum não pode apagar a sombra da pendência.
  await pending.record([PART_PENDING]);
  await common.discard([PART_COMMON]);
  assert.equal(fs.existsSync(pendingShadow), true, 'esvaziar o comum preserva a sombra do journal de pendência');
  assert.deepEqual((await pending.load()).map((p) => p.msgId), [22], 'journal de pendência continua legível');
});

test('recuperacao de corrupcao nao mistura as partes dos dois journals', async (t) => {
  const dir = makeDir(t);
  const common = new OrphanDeleteJournal(dir);
  const pending = new OrphanDeleteJournal(dir, null, PENDING);
  await common.record([PART_COMMON]);
  await pending.record([PART_PENDING]);

  // Corrompe o principal da pendência: a recuperação precisa cair na sombra DA PENDÊNCIA.
  fs.writeFileSync(`${dir}/orphan-deletes-pending.json`, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const recovered = await new OrphanDeleteJournal(dir, null, PENDING).load();
  assert.deepEqual(recovered.map((p) => p.msgId), [22], 'pendência corrompida recupera só as próprias partes');

  // Corrompe o principal do comum: recupera só as partes do comum.
  fs.writeFileSync(`${dir}/orphan-deletes.json`, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const recoveredCommon = await new OrphanDeleteJournal(dir).load();
  assert.deepEqual(recoveredCommon.map((p) => p.msgId), [11], 'journal comum corrompido recupera só as próprias partes');
});

test('a varredura de temporarios reconhece os .tmp orfaos do journal de pendencia', async (t) => {
  const dir = makeDir(t);
  const pending = new OrphanDeleteJournal(dir, null, PENDING);
  const orphanTmp = `${dir}/orphan-deletes-pending.json.1234.abcd.tmp`;
  const commonOrphanTmp = `${dir}/orphan-deletes.json.1234.abcd.tmp`;
  fs.writeFileSync(orphanTmp, '{"msgId":22}');
  fs.writeFileSync(commonOrphanTmp, '{"msgId":11}');

  const result = await pending.sweepOrphanTmpFiles();

  assert.equal(fs.existsSync(orphanTmp), false, '.tmp órfão do journal de pendência é reconhecido e removido');
  assert.equal(fs.existsSync(commonOrphanTmp), true, 'a varredura da pendência não toca nos .tmp do journal comum');
  assert.equal(result.arquivos, 1);
});
