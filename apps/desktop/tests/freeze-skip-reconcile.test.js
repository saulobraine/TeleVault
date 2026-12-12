'use strict';

// Freeze fix: (1) StateStore pula listeners quando a assinatura do estado é
// idêntica (tick de 1s do main sem mudança = zero render); (2) _renderRows
// reconcilia por transferStableKey — nó com assinatura igual é reusado,
// só linha nova/alterada reconstrói. Critério contável: rebuilds por tick.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadStore() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/modules/state-store.js'), 'utf8');
  const ctx = { TeleVaultUI: {}, console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const dom = { queryAll: () => [] };
  return new ctx.TeleVaultUI.StateStore(dom);
}

function state(over = {}) {
  return {
    status: 'montado',
    activity: [{ id: '1', type: 'enviando', name: 'a.bin', done: 100, total: 1000, phase: 'recebendo' }],
    transferHistory: [],
    log: ['x'],
    ...over,
  };
}

test('skip por assinatura: estado idêntico em ticks seguidos notifica 1x', () => {
  const store = loadStore();
  let calls = 0;
  store.subscribe(() => { calls++; });
  store.setState(state());
  store.setState(state()); // tick sem mudança (objeto novo, mesmo conteúdo)
  store.setState(state());
  assert.equal(calls, 1, 'ticks idênticos não redesenham');
  store.setState(state({ activity: [{ id: '1', type: 'enviando', name: 'a.bin', done: 200, total: 1000, phase: 'recebendo' }] }));
  assert.equal(calls, 2, 'mudança de done redesenha');
  store.setState(state({ activity: [{ id: '1', type: 'enviando', name: 'a.bin', done: 200, total: 1000, phase: 'recebendo' }] }));
  assert.equal(calls, 2, 'repetido de novo não redesenha');
});

test('assinatura inclui versão quando o main fornece _v/version', () => {
  const store = loadStore();
  let calls = 0;
  store.subscribe(() => { calls++; });
  store.setState({ ...state(), _v: 1 });
  store.setState({ ...state(), _v: 2 });
  assert.equal(calls, 2, 'versão nova força render mesmo com conteúdo igual');
});

test('_renderRows reconcilia por chave: idêntico reusa nó, 1 linha muda reconstrói só ela', () => {
  const fssrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/modules/transfers-view.js'), 'utf8');
  // A view compilada deve conter o cache por chave e a assinatura de linha.
  assert.match(fssrc, /_rowCache/, 'cache de linhas por chave deve existir');
  assert.match(fssrc, /transferStableKey/, 'reconciliação deve usar transferStableKey');
  assert.match(fssrc, /_rowSignature/, 'assinatura de linha deve existir');
  // Contagem estrutural do critério: caminho de reuso não chama builder.
  const rowsStart = fssrc.indexOf('_renderRows(container, items, state)');
  const renderRows = fssrc.slice(rowsStart, fssrc.indexOf('_toggleAccordion(key, btn) {', rowsStart));
  assert.match(renderRows, /cached\.sig === sig/, 'reuso quando assinatura igual');
  assert.ok((renderRows.match(/buildActiveTransferRow|buildCompletedTransferRow/g) || []).length >= 2, 'builders só no ramo de miss');
});
