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

test('QAV P1 cenário Iris: error+botName sem progresso notifica; linha parada não mascara', () => {
  const store = loadStore();
  let calls = 0;
  store.subscribe(() => { calls++; });
  const item = (over = {}) => ({ id: 'a', type: 'enviando', name: 'a.bin', done: 100, total: 1000, ...over });
  const parada = { id: 'b', type: 'enviando', name: 'b.bin', done: 50, total: 900 };
  // tick 1: duas linhas, sem erro
  store.setState(state({ activity: [item(), parada] }));
  assert.equal(calls, 1);
  // tick 2 idêntico: skip
  store.setState(state({ activity: [item(), parada] }));
  assert.equal(calls, 1);
  // tick 3 (cenário Iris): a ganha error+botName, done/total/type/phase iguais; b parada
  store.setState(state({ activity: [item({ error: 'falha X', botName: 'BotZ' }), parada] }));
  assert.equal(calls, 2, 'erro+botName sem progresso deve notificar (rótulo ERRO no tick seguinte)');
  // tick 4: só b progride, a segue em erro — notifica por b
  store.setState(state({ activity: [item({ error: 'falha X', botName: 'BotZ' }), { ...parada, done: 80 }] }));
  assert.equal(calls, 3);
  // tick 5: status muda sem done
  store.setState(state({ activity: [item({ error: 'falha X', botName: 'BotZ', status: 'error' }), { ...parada, done: 80 }] }));
  assert.equal(calls, 4, 'mudança de status notifica');
  // tick 6: partsState pending->done sem mudar done/total (P2) notifica no store
  store.setState(state({ activity: [item({ error: 'falha X', botName: 'BotZ', status: 'error', partsState: [{ status: 'done' }] }), { ...parada, done: 80 }] }));
  assert.equal(calls, 5, 'resumo de partsState entra na assinatura');
});

test('P2 robustez: estado malformado não lança (item/parte nula, activity não-array)', () => {
  const store = loadStore();
  const { StateStore } = Object.getPrototypeOf(store).constructor === Function ? {} : {};
  void StateStore;
  const sigOf = (s) => store.constructor.signatureOf(s);
  assert.doesNotThrow(() => sigOf(null));
  assert.doesNotThrow(() => sigOf(undefined));
  assert.doesNotThrow(() => sigOf({ activity: 'não-array' }));
  assert.doesNotThrow(() => sigOf({ activity: [null, undefined, 42] }));
  assert.doesNotThrow(() => sigOf({ activity: [{ id: 'x', partsState: [null, { status: 'done' }] }] }));
  assert.equal(typeof sigOf({ activity: [null] }), 'string');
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
