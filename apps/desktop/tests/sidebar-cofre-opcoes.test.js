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

test('sidebar: sem atalhos de teclado nos menus', () => {
  assert.ok(!html.includes('nav-kbd'));
});

test('drive card actions do not show keyboard shortcut hints', () => {
  for (const id of ['btnGoTransfers', 'btnUnmount', 'btnOpenDrive']) {
    const start = html.indexOf('id=\"' + id + '\"');
    assert.ok(start > -1, 'button ' + id + ' must exist');
    const open = html.lastIndexOf('<button', start);
    const close = html.indexOf('</button>', start);
    assert.ok(open > -1 && close > start, 'button markup must be complete');
    assert.ok(!/class=\"kbd-(?:inline|prim)\"/.test(html.slice(open, close)), id + ' must not show a shortcut hint');
  }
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
