'use strict';
// Regression: daily log rotation + retention, and conflict-copy policy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { FileLogger, dayStamp } = require(path.join(ROOT, 'src/main/file-logger.js'));
const { conflictCopyPath } = require(path.join(ROOT, 'src/cfapi/sync-state.js'));

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('FileLogger grava por dia e nomeia o arquivo com a data local', () => {
  const dir = tempDir('tv-log-');
  let now = new Date(2026, 11, 4, 10, 0, 0);
  const logger = new FileLogger({ logDir: dir, prefix: 'main', now: () => now });

  logger.log('primeira linha');
  const day1 = path.join(dir, 'main-2026-12-04.log');
  assert.ok(fs.existsSync(day1), 'arquivo do dia 4 deve existir');
  assert.match(fs.readFileSync(day1, 'utf8'), /10:00:00\.000 primeira linha/);

  // Cross midnight: a new file appears and the old one stops growing.
  now = new Date(2026, 11, 5, 0, 0, 1);
  logger.log('segunda linha');
  const day2 = path.join(dir, 'main-2026-12-05.log');
  assert.ok(fs.existsSync(day2), 'arquivo do dia 5 deve existir');
  assert.match(fs.readFileSync(day2, 'utf8'), /00:00:01\.000 segunda linha/);
  assert.doesNotMatch(fs.readFileSync(day1, 'utf8'), /segunda linha/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('FileLogger apaga arquivos além da retenção e preserva os recentes', () => {
  const dir = tempDir('tv-retention-');
  const stale = path.join(dir, 'main-2026-11-01.log');
  const fresh = path.join(dir, 'main-2026-12-03.log');
  fs.writeFileSync(stale, 'velho\n');
  fs.writeFileSync(fresh, 'novo\n');

  new FileLogger({
    logDir: dir,
    prefix: 'main',
    retentionDays: 7,
    now: () => new Date(2026, 11, 4, 12, 0, 0),
  });

  assert.equal(fs.existsSync(stale), false, 'arquivo com 33 dias deve ser apagado');
  assert.equal(fs.existsSync(fresh), true, 'arquivo do dia anterior deve permanecer');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('FileLogger não derruba o app quando o diretório é inválido', () => {
  const dir = tempDir('tv-bad-');
  const logger = new FileLogger({ logDir: path.join(dir, 'ok') });
  assert.doesNotThrow(() => logger.log('linha'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dayStamp formata data local com zero à esquerda', () => {
  assert.equal(dayStamp(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05');
});

test('conflictCopyPath gera irmão com timestamp preservando a extensão', () => {
  const at = Date.parse('2026-12-04T18:42:07.123Z');
  const copy = conflictCopyPath('/Vault/Fotos/foto.jpg', at);

  assert.match(copy, /^\/Vault\/Fotos\/foto \(conflito .+\)\.jpg$/);
  assert.ok(copy.startsWith('/Vault/Fotos/'), 'a cópia fica na mesma pasta');
  assert.ok(copy.endsWith('.jpg'), 'a extensão é preservada');
  assert.notEqual(copy, '/Vault/Fotos/foto.jpg', 'não sobrescreve o original');
});

test('conflictCopyPath lida com arquivo sem extensão', () => {
  const copy = conflictCopyPath('/Vault/LEIAME', Date.parse('2026-12-04T00:00:00Z'));
  assert.match(copy, /^\/Vault\/LEIAME \(conflito .+\)$/);
});

test('redactArgs mascara segredos em IPC e preserva campos de debug', () => {
  const { redactArgs } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));

  const out = redactArgs([{ password: 'senha123', remember: true, apiId: '42' }]);
  assert.doesNotMatch(out, /senha123/, 'a senha nunca pode aparecer no log');
  assert.match(out, /\[redacted\]/);
  assert.match(out, /"remember":true/, 'campos não secretos continuam legíveis');
  assert.match(out, /"apiId":"42"/);

  const nested = redactArgs([{ opts: { newPassword: 'troca', hint: 'dica' } }]);
  assert.doesNotMatch(nested, /troca|dica/, 'campos aninhados também são mascarados');

  const clone = {}; clone.self = clone;
  assert.doesNotThrow(() => redactArgs([clone]), 'estrutura circular não pode quebrar o log');
});

test('FileLogger poda diagnosticos arquivados alem da retencao pela mesma janela', () => {
  const dir = tempDir('tv-retention-archived-');
  const now = new Date(2026, 11, 4, 12, 0, 0);
  const old = now.getTime() - 20 * 86_400_000;
  const recent = now.getTime() - 86_400_000;
  const writeAged = (name, mtimeMs) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'arquivado\n');
    fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  };
  writeAged('startup-lock-111.log', old);
  writeAged('startup-lock-222.log', recent);
  writeAged('startup-diagnostics-333.log', old);
  writeAged('startup-diagnostics-444.log', now.getTime());
  writeAged('televault-startup-diagnostics-555.log', old);
  writeAged('outro-arquivo.log', old);
  const staleMain = path.join(dir, 'main-2026-11-01.log');
  fs.writeFileSync(staleMain, 'velho\n');
  const freshMain = path.join(dir, 'main-2026-12-04.log');
  fs.writeFileSync(freshMain, 'hoje\n');

  new FileLogger({ logDir: dir, prefix: 'main', retentionDays: 7, now: () => now });

  assert.equal(fs.existsSync(path.join(dir, 'startup-lock-111.log')), false, 'startup-lock antigo podado');
  assert.equal(fs.existsSync(path.join(dir, 'startup-lock-222.log')), true, 'startup-lock recente fica');
  assert.equal(fs.existsSync(path.join(dir, 'startup-diagnostics-333.log')), false, 'diagnostics antigo podado');
  assert.equal(fs.existsSync(path.join(dir, 'startup-diagnostics-444.log')), true, 'diagnostics do boot atual nunca podado no proprio boot');
  assert.equal(fs.existsSync(path.join(dir, 'televault-startup-diagnostics-555.log')), false, 'diagnostics arquivado com nome real podado');
  assert.equal(fs.existsSync(path.join(dir, 'outro-arquivo.log')), true, 'fora dos prefixos arquivados nao toca');
  assert.equal(fs.existsSync(staleMain), false, 'main- antigo continua podado');
  assert.equal(fs.existsSync(freshMain), true, 'main- de hoje intocado');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('redactArgs mascara botTokens e nomes com substring de segredo', () => {
  const { redactArgs } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));

  const legacy = redactArgs([{ botTokens: ['token-legado-mock'] }]);
  assert.ok(!legacy.includes('token-legado-mock'), 'botTokens legado nunca pode aparecer no log');

  const upper = redactArgs([{ SENHA: 'segredo-mock', Password: 'outro-mock' }]);
  assert.ok(!upper.includes('segredo-mock'), 'campo SENHA maiúsculo nunca pode aparecer no log');
  assert.ok(!upper.includes('outro-mock'), 'campo Password capitalizado nunca pode aparecer no log');
});

test('registerEnveloped mascara segredos posicionais de entrar/senha/vaultExportarChave/enviarCodigo no log', async () => {
  const { registerEnveloped } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));
  const cases = [
    ['entrar', 'codigo-mock-999'],
    ['senha', 'senha-2fa-mock'],
    ['vaultExportarChave', 'export-pw-mock'],
    ['enviarCodigo', '+55001198765-mock'],
  ];
  for (const [channel, secret] of cases) {
    let handler = null;
    const lines = [];
    registerEnveloped({ handle: (_channel, fn) => { handler = fn; } }, channel, async () => ({ ok: true }), (line) => lines.push(line));
    await handler({}, secret);
    const joined = lines.join('\n');
    assert.ok(!joined.includes(secret), `${channel} nunca pode logar o segredo posicional`);
    assert.match(joined, /\[redacted\]/, `${channel} deve registrar a máscara`);
  }
});
