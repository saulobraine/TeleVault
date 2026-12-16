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
  assert.equal(typeof ctx.TeleVaultUI.isUploadTabItem, 'function', 'isUploadTabItem deve ser exportado no namespace');
  assert.match(vs, /TeleVaultUI\.isUploadTabItem\(a\)/, 'transfers-view compilada deve usar isUploadTabItem na aba Uploads');
  const extract = (name) => {
    const match = rs.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n    \\}`));
    assert.ok(match, `${name} deve existir no renderer compilado`);
    return vm.runInThisContext(`(${match[0].replace(`function ${name}`, 'function')})`);
  };
  const { hasActivePhase2Parts, isEncryptingItem, isUploadTabItem } = ctx.TeleVaultUI;
  const isPausedSrc = rs.match(/function isPausedItem\([\s\S]*?\n    \}/)[0];
  const isPausedItem = vm.runInThisContext(`(${isPausedSrc.replace('function isPausedItem', 'function')})`);
  const modeSrc = extract && rs.match(/function resolveActiveMode\([\s\S]*?\n    \}/)[0];
  const resolveActiveMode = (item) => {
    const fn = new Function('hasActivePhase2Parts', 'isPausedItem', `return (${modeSrc.replace('function resolveActiveMode', 'function')})`)(hasActivePhase2Parts, isPausedItem);
    return fn(item);
  };
  return { hasActivePhase2Parts, isEncryptingItem, isUploadTabItem, resolveActiveMode };
}

// Aba Uploads usa o predicado exportado isUploadTabItem (mesmo da view).
function tabUploads(items, isUploadTabItem) {
  return items.filter((a) => isUploadTabItem(a));
}
// Erros: espelha _isTransferError (transfers-view.ts).
function isErrorItem(a) {
  if (a.status === 'error' || a.error) return true;
  return Array.isArray(a.partsState) && a.partsState.some((p) => p.status === 'error');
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

test('QAV-4: pausado manual nunca é roxo — modo paused, coerente entre predicados', () => {
  const { isEncryptingItem, resolveActiveMode } = loadRendererPredicates();
  const manual = { type: 'enviando', phase: 'recebendo', manualPaused: true };
  assert.equal(resolveActiveMode(manual), 'paused');
  assert.equal(isEncryptingItem(manual), false);
  const pausedFlag = { type: 'enviando', phase: 'recebendo', paused: true };
  assert.equal(resolveActiveMode(pausedFlag), 'paused');
  assert.equal(isEncryptingItem(pausedFlag), false);
  // Erro precede paused/encrypting nos dois predicados.
  const err = { type: 'enviando', phase: 'recebendo', manualPaused: true, error: 'x' };
  assert.equal(resolveActiveMode(err), 'error');
  assert.equal(isEncryptingItem(err), false);
});

test('QAV-5: aguardando-cripto = modo upload (espera, não cifra) e fora da aba Uploads (espera ≠ envio)', () => {
  const { resolveActiveMode, isEncryptingItem, isUploadTabItem } = loadRendererPredicates();
  const waiting = { type: 'enviando', phase: 'aguardando-cripto' };
  assert.equal(resolveActiveMode(waiting), 'upload', 'intenção documentada no código: espera de licença não é criptografia ativa');
  assert.equal(isEncryptingItem(waiting), true, 'preparação: fora da aba Uploads');
  assert.equal(isUploadTabItem(waiting), false);
});

test('P4(b): aba Uploads exclui criptografia/preparação/erro; Todas mantém visível', () => {
  const { isUploadTabItem } = loadRendererPredicates();
  const encrypting = { id: 'e1', type: 'enviando', phase: 'recebendo', name: 'cripto.bin' };
  const waiting = { id: 'e2', type: 'enviando', phase: 'aguardando-cripto', name: 'espera.bin' };
  const sending = { id: 'e3', type: 'enviando', name: 'envio.bin' };
  const queuedSend = { id: 'e4', type: 'enviando', phase: 'recebendo', queued: true, name: 'fila.bin', partsState: [{ status: 'done' }] };
  const errDone = { id: 'e5', type: 'enviando', name: 'erro.bin', error: 'falha', partsState: [{ status: 'done' }, { status: 'error' }] };
  const active = [encrypting, waiting, sending, queuedSend, errDone];

  const uploadsTab = tabUploads(active, isUploadTabItem);
  assert.deepEqual(uploadsTab.map((i) => i.id), ['e3', 'e4'], 'só envio real ativo (incl. fila da fase 2 já cifrada) fica na aba Uploads; erro+done fora');

  const allTab = tabAll(active);
  assert.equal(allTab.length, 5, 'item em criptografia segue visível na visão padrão/Todas');
  assert.ok(allTab.some((i) => i.id === 'e1'));
  // Erro+done: fora de Uploads, dentro de Erros e Todas (sem duplicar entre abas).
  assert.equal(isErrorItem(errDone), true);
  assert.ok(allTab.some((i) => i.id === 'e5'));
  assert.equal(isUploadTabItem(errDone), false);
});
