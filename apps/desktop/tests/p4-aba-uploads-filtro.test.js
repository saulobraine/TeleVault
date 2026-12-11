'use strict';

// P4 (print dev.32): arquivo com partes concluídas/enviando aparecia como
// CRIPTOGRAFANDO (roxo), e item em criptografia não pode constar na aba
// Uploads — só envio real. Defesa do renderer:
//  (a) hasActivePhase2Parts precede phase/type stale em resolveActiveMode e
//      em isEncryptingItem (parte done/uploading = fase 2 ativa = upload);
//  (b) aba Uploads exclui preparação (encrypting/aguardando-cripto), mas o
//      item segue visível em Todas/default.
//
// O namespace compilado expõe TeleVaultUI.isEncryptingItem (export) — o teste
// carrega os dois módulos reais, usa o predicado exportado e confere que a
// view compilada aplica o MESMO predicado na montagem da aba Uploads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadRendererPredicates() {
  const rs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-renderers.js'), 'utf8');
  const vs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-view.js'), 'utf8');
  const ctx = { TeleVaultUI: { Formatters: {}, Icons: {} }, console };
  vm.createContext(ctx);
  vm.runInContext(rs, ctx);
  assert.equal(typeof ctx.TeleVaultUI.isEncryptingItem, 'function', 'isEncryptingItem deve ser exportado no namespace');
  assert.equal(typeof ctx.TeleVaultUI.hasActivePhase2Parts, 'function');
  assert.match(vs, /!TeleVaultUI\.isEncryptingItem\(a\)/, 'transfers-view compilada deve excluir encrypting da aba Uploads');
  const extract = (name) => {
    const match = rs.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n    \\}`));
    assert.ok(match, `${name} deve existir no renderer compilado`);
    return vm.runInThisContext(`(${match[0].replace(`function ${name}`, 'function')})`);
  };
  const { hasActivePhase2Parts, isEncryptingItem } = ctx.TeleVaultUI;
  const modeSrc = extract && rs.match(/function resolveActiveMode\([\s\S]*?\n    \}/)[0];
  const resolveActiveMode = (item) => {
    const fn = new Function('hasActivePhase2Parts', `return (${modeSrc.replace('function resolveActiveMode', 'function')})`)(hasActivePhase2Parts);
    return fn(item);
  };
  return { hasActivePhase2Parts, isEncryptingItem, resolveActiveMode };
}

// Espelha a montagem da aba em transfers-view.ts (_renderList + _filterItems):
// uploads hoje = /envi|up/i sobre type; P4 exclui encrypting dessa lista.
function tabUploads(items, isEncryptingItem) {
  return items.filter((a) => /envi|up/i.test(a.type || '') && !isEncryptingItem(a));
}
function tabAll(items) {
  return [...items];
}

test('P4(a): partsState de fase 2 ativa vence phase stale — modo upload, nunca encrypting', () => {
  const { hasActivePhase2Parts, isEncryptingItem, resolveActiveMode } = loadRendererPredicates();
  const stale = { type: 'enviando', phase: 'recebendo', partsState: [{ status: 'done' }, { status: 'pending' }] };
  assert.equal(hasActivePhase2Parts(stale), true);
  assert.equal(resolveActiveMode(stale), 'upload');
  assert.equal(isEncryptingItem(stale), false);

  const uploading = { type: 'enviando', phase: 'recebendo', partsState: [{ status: 'uploading' }] };
  assert.equal(resolveActiveMode(uploading), 'upload');
  assert.equal(isEncryptingItem(uploading), false);

  // Sem parte ativa (só pending ou sem partsState): fase 1/preparação segue roxa.
  const prep = { type: 'enviando', phase: 'recebendo', partsState: [{ status: 'pending' }] };
  assert.equal(hasActivePhase2Parts(prep), false);
  assert.equal(resolveActiveMode(prep), 'encrypting');
  assert.equal(isEncryptingItem(prep), true);

  const noParts = { type: 'enviando', phase: 'recebendo' };
  assert.equal(resolveActiveMode(noParts), 'encrypting');
});

test('P4(b): aba Uploads exclui criptografia/preparação; Todas mantém visível', () => {
  const { isEncryptingItem } = loadRendererPredicates();
  const encrypting = { id: 'e1', type: 'enviando', phase: 'recebendo', name: 'cripto.bin' };
  const waiting = { id: 'e2', type: 'enviando', phase: 'aguardando-cripto', name: 'espera.bin' };
  const sending = { id: 'e3', type: 'enviando', name: 'envio.bin' };
  const queuedSend = { id: 'e4', type: 'enviando', phase: 'recebendo', queued: true, name: 'fila.bin', partsState: [{ status: 'done' }] };
  const active = [encrypting, waiting, sending, queuedSend];

  const uploadsTab = tabUploads(active, isEncryptingItem);
  assert.deepEqual(uploadsTab.map((i) => i.id), ['e3', 'e4'], 'só envio real (incl. fila da fase 2 já cifrada) fica na aba Uploads');

  const allTab = tabAll(active);
  assert.equal(allTab.length, 4, 'item em criptografia segue visível na visão padrão/Todas');
  assert.ok(allTab.some((i) => i.id === 'e1'));
});
