'use strict';
// Contrato estrutural (2026-12-10): sidebar sem Cofre/Opcoes, ordem final e Opcoes via perfil.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const navLabels = [...html.matchAll(/<span class="nav-label">([^<]+)<\/span>/g)].map((m) => m[1]);

test('sidebar: ordem final sem Cofre/Opcoes', () => {
  assert.deepEqual(navLabels, ['Unidade', 'Arquivos', 'Transferências', 'Sincronizar', 'Registro', 'Auditoria']);
});

test('sidebar: sem data-tela desbloquear/opcoes; kbd 4/5 nao renumerados', () => {
  assert.ok(!html.includes('data-tela="desbloquear"'));
  assert.ok(!html.includes('data-tela="opcoes"'));
  assert.ok(html.includes('>⌘4</span>') && html.includes('>⌘5</span>'));
});

test('cofre bloqueado: card de desbloqueio vive em screenDrive, sem screenUnlock', () => {
  assert.ok(!html.includes('id="screenUnlock"'));
  const drive = html.indexOf('id="screenDrive"');
  const unlock = html.indexOf('id="wrapUnlockVault"');
  const ghost = html.indexOf('id="vaultGhostPreview"');
  assert.ok(drive > -1 && unlock > drive && ghost > unlock);
});

test('opcoes segue acessivel pelo popover do perfil', () => {
  assert.ok(html.includes('data-profile-action="options"'));
});
