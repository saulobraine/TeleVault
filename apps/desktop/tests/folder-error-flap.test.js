'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeEl {
  static current = null;
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.textContent = '';
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.open = false;
    this.isConnected = true;
    this._focusCalls = 0;
    this._classes = new Set();
    let classNameValue = '';
    const classes = this._classes;
    Object.defineProperty(this, 'className', {
      get() { return classNameValue; },
      set(v) { classNameValue = String(v); classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((t) => classes.add(t)); },
    });
    this.classList = {
      add: (...tokens) => tokens.forEach((token) => { classes.add(token); classNameValue = [...classes].join(' '); }),
      remove: (...tokens) => tokens.forEach((token) => { classes.delete(token); classNameValue = [...classes].join(' '); }),
      toggle: (token, force) => { const on = force === undefined ? !classes.has(token) : Boolean(force); if (on) classes.add(token); else classes.delete(token); classNameValue = [...classes].join(' '); return on; },
      contains: (token) => classes.has(token),
    };
  }
  setAttribute(name, value) { this.attrs.set(String(name), String(value)); }
  getAttribute(name) { return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null; }
  removeAttribute(name) { this.attrs.delete(String(name)); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  click() {}
  focus() { this._focusCalls += 1; FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  closest() { return null; }
  getBoundingClientRect() { return { right: 300, bottom: 100, left: 0, top: 0 }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

function walk(el, out = []) {
  out.push(el);
  for (const child of el.children || []) walk(child, out);
  return out;
}

function loadUi() {
  FakeEl.current = null;
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeEl('div', id));
    return elements.get(id);
  };
  const dom = {
    byId,
    setText(id, text) { byId(id).textContent = String(text); },
    toggleHidden(id, hidden) { byId(id).classList.toggle('hidden', Boolean(hidden)); },
    query() { return null; },
    queryAll() { return []; },
  };
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    document: {
      createElement: (tag) => new FakeEl(tag),
      createElementNS: (_ns, tag) => new FakeEl(tag),
      createDocumentFragment: () => new FakeEl('fragment'),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, innerWidth: 1400, innerHeight: 900, localStorage: { getItem: () => null, setItem() {} } },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  Object.defineProperty(context.document, 'activeElement', { get: () => FakeEl.current });
  const load = (rel) => vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  load('renderer/modules/dom.js');
  load('renderer/modules/files-helpers.js');
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/files-view.js');
  return { context, dom, byId };
}

const PASTA = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3, bytes: 1, apagado: false, off: false };
const PASTA_B = { chave: 'k2', path: '/Fotos', title: 'Fotos', arquivos: 5, bytes: 1, apagado: false, off: false };
const MSG1 = 'Falha ao sincronizar a pasta.';
const MSG2 = 'Falha de leitura ou escrita.';

function stateWith(errosPorPasta, pastas = [PASTA]) {
  return {
    sync: { pastas, pausado: false, rodando: false, marcadas: 0, errosPorPasta },
    vault: { status: 'desbloqueado' },
    mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' },
  };
}

test('flap do announcer: aparecer→limpar→reaparecer igual→mudar de message anuncia uma vez por transição e nunca rouba foco', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;

  const announcer = byId('folder-error-announcer');
  const history = [];
  let value = '';
  Object.defineProperty(announcer, 'textContent', {
    get() { return value; },
    set(v) { value = String(v); history.push(value); },
  });

  const err = (message) => ({ k1: { code: 'job-failed', message, at: 1, count: 1 } });
  const render = (erros) => {
    view._lastState = stateWith(erros);
    view._renderFolderTree();
  };
  // Foco do usuário: botão fora do host re-renderizado (header do painel).
  const focusedMarker = byId('btn-create-folder');
  FakeEl.current = focusedMarker;
  const cardFocusCalls = () => walk(byId('folder-tree')).reduce((sum, el) => sum + (el._focusCalls || 0), 0);

  render(undefined);
  assert.equal(history.length, 0, 'seed inicial não anuncia');

  render(err(MSG1));
  assert.equal(history.length, 1, 'aparecer anuncia uma vez');
  assert.ok(history[0].includes(MSG1), 'anúncio 1 traz a message verbatim');
  assert.equal(FakeEl.current, focusedMarker, 'foco intacto ao anunciar o erro');

  render(err(MSG1));
  assert.equal(history.length, 1, 're-render idêntico não reanuncia');

  render(undefined);
  assert.equal(history.length, 2, 'limpar anuncia uma vez');
  assert.ok(history[1].includes('erro resolvido'), 'anúncio 2 é a limpeza');
  assert.equal(FakeEl.current, focusedMarker, 'foco intacto ao anunciar a limpeza');

  render(err(MSG1));
  assert.equal(history.length, 3, 'reaparecer com a mesma message anuncia de novo (transição nova)');
  assert.ok(history[2].includes(MSG1), 'anúncio 3 repete a message');
  assert.equal(FakeEl.current, focusedMarker, 'foco intacto ao reaparecer');

  render(err(MSG2));
  assert.equal(history.length, 4, 'mudança de message anuncia a nova');
  assert.ok(history[3].includes(MSG2), 'anúncio 4 traz a segunda message');
  assert.ok(!history[3].includes(MSG1), 'message antiga não aparece no anúncio novo');
  assert.equal(FakeEl.current, focusedMarker, 'foco intacto ao mudar a message');

  render(err(MSG2));
  assert.equal(history.length, 4, 're-render idêntico após a troca não reanuncia');
  assert.equal(FakeEl.current, focusedMarker, 'foco intacto no fim da sequência');
  assert.equal(cardFocusCalls(), 0, 'announcer nunca chamou focus() em botão do painel');
});
test('duas pastas: transição em uma só anuncia somente ela — e o inverso na mesma sequência', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;

  const announcer = byId('folder-error-announcer');
  const history = [];
  let value = '';
  Object.defineProperty(announcer, 'textContent', {
    get() { return value; },
    set(v) { value = String(v); history.push(value); },
  });

  const both = [PASTA, PASTA_B];
  const render = (erros) => {
    view._lastState = stateWith(erros, both);
    view._renderFolderTree();
  };
  const errA = (message) => ({ k1: { code: 'job-failed', message, at: 1, count: 1 } });
  const errB = (message) => ({ k2: { code: 'io-failed', message, at: 1, count: 1 } });

  render(undefined);
  assert.equal(history.length, 0, 'seed limpo das duas pastas não anuncia');

  render(errA(MSG1));
  assert.equal(history.length, 1, 'erro só em Docs anuncia uma vez');
  assert.ok(history[0].includes('Docs') && history[0].includes(MSG1), 'anúncio nomeia Docs com a message');
  assert.ok(!history[0].includes('Fotos'), 'anúncio não mistura a pasta vizinha');

  render({ ...errA(MSG1), ...errB(MSG2) });
  assert.equal(history.length, 2, 'erro novo só em Fotos anuncia de novo');
  assert.ok(history[1].includes('Fotos') && history[1].includes(MSG2), 'anúncio nomeia Fotos com a segunda message');
  assert.ok(!history[1].includes('Docs'), 'Docs inalterada não entra no anúncio');

  render({ ...errA(MSG2), ...errB(MSG2) });
  assert.equal(history.length, 3, 'troca de message só em Docs anuncia de novo');
  assert.ok(history[2].includes('Docs') && history[2].includes(MSG2), 'anúncio nomeia Docs com a nova message');
  assert.ok(!history[2].includes('Fotos'), 'Fotos inalterada não entra no anúncio');

  render(errA(MSG2));
  assert.equal(history.length, 4, 'limpeza só em Fotos anuncia de novo');
  assert.ok(history[3].includes('Fotos') && history[3].includes('erro resolvido'), 'anúncio nomeia Fotos resolvida');
  assert.ok(!history[3].includes('Docs'), 'Docs ainda em erro não entra no anúncio de limpeza');
});
test('ramo de listagem: erro que limpa durante _listingError anuncia uma vez só na saída; ciclo completo dentro da janela não anuncia nada', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;

  const announcer = byId('folder-error-announcer');
  const history = [];
  let value = '';
  Object.defineProperty(announcer, 'textContent', {
    get() { return value; },
    set(v) { value = String(v); history.push(value); },
  });

  const err = (message) => ({ k1: { code: 'job-failed', message, at: 1, count: 1 } });
  const render = (erros) => {
    view._lastState = stateWith(erros, [PASTA]);
    view._renderFolderTree();
  };
  const collect = (el) => `${el.textContent || ''} ${(el.children || []).map(collect).join(' ')}`;

  // Ponta (a): erro presente, janela de listagem abre, erro limpa dentro dela.
  render(undefined);
  render(err(MSG1));
  assert.equal(history.length, 1, 'erro anunciado antes da janela');
  assert.ok(history[0].includes(MSG1));

  view._listingError = 'Falha ao listar a pasta.';
  render(err(MSG1));
  assert.equal(history.length, 1, 'durante o ramo de listagem nada é anunciado');
  assert.ok(collect(byId('folder-tree')).includes('Falha ao listar'), 'host mostra o erro de listagem, não o card');

  render(undefined);
  assert.equal(history.length, 1, 'limpeza dentro da janela segue adiada (nenhum anúncio durante)');

  view._listingError = null;
  render(undefined);
  assert.equal(history.length, 2, 'na saída do ramo a limpeza anuncia uma única vez');
  assert.ok(history[1].includes('Docs') && history[1].includes('erro resolvido'), 'anúncio adiado de resolução na saída');

  render(undefined);
  assert.equal(history.length, 2, 'render seguinte idêntico não reanuncia a limpeza adiada');

  // Ponta (b): ciclo completo de aparecer e limpar dentro da janela.
  view._listingError = 'Falha ao listar a pasta.';
  render(err(MSG1));
  render(undefined);
  view._listingError = null;
  render(undefined);
  assert.equal(history.length, 2, 'aparecer+limpar dentro da janela não produz anúncio');
  assert.equal(announcer.textContent, history[1], 'announcer permanece no último anúncio real');
});
function announcerView() {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;
  const announcer = byId('folder-error-announcer');
  const history = [];
  let value = '';
  Object.defineProperty(announcer, 'textContent', {
    get() { return value; },
    set(v) { value = String(v); history.push(value); },
  });
  const render = (erros, pastas) => {
    view._lastState = stateWith(erros, pastas);
    view._renderFolderTree();
  };
  const marker = byId('btn-create-folder');
  FakeEl.current = marker;
  return { view, byId, announcer, history, render, marker };
}

const errK1 = (message) => ({ k1: { code: 'job-failed', message, at: 1, count: 1 } });

test('remover e re-adicionar (a): sai com erro e volta sem erro — nenhum movimento anuncia', () => {
  const { history, render, marker } = announcerView();

  render(undefined, [PASTA]);
  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 1, 'erro anunciado antes da saída');

  render(undefined, []);
  assert.equal(history.length, 1, 'saída com erro presente é remoção silenciosa (guarda da rodada 17)');

  render(undefined, [PASTA]);
  assert.equal(history.length, 1, 'volta sem erro não anuncia (mapa anterior já não tinha a pasta)');
  assert.equal(FakeEl.current, marker, 'foco intacto nos dois movimentos');
});

test('remover e re-adicionar (b): sai limpo e volta com erro novo — anuncia exatamente uma vez na volta', () => {
  const { history, render, marker } = announcerView();

  render(undefined, [PASTA]);
  render(undefined, []);
  assert.equal(history.length, 0, 'saída limpa não anuncia');

  render(errK1(MSG2), [PASTA]);
  assert.equal(history.length, 1, 'volta com erro novo anuncia uma vez');
  assert.ok(history[0].includes('Docs') && history[0].includes(MSG2), 'anúncio nomeia a pasta e a message nova');

  render(errK1(MSG2), [PASTA]);
  assert.equal(history.length, 1, 'render seguinte idêntico não reanuncia');
  assert.equal(FakeEl.current, marker, 'foco intacto');
});

test('remover e re-adicionar (c): sai com erro e volta com o mesmo erro — reaparecimento é aparecimento, anuncia uma vez', () => {
  const { history, render, marker } = announcerView();

  render(undefined, [PASTA]);
  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 1, 'aparecimento inicial anuncia');

  render(undefined, []);
  assert.equal(history.length, 1, 'saída silenciosa: mapa anterior é atualizado sem a pasta');

  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 2, 'volta com o mesmo erro anuncia de novo (transição contra o mapa sem a pasta)');
  assert.ok(history[1].includes('Docs') && history[1].includes(MSG1), 'anúncio da volta repete nome e message');

  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 2, 'uma vez só: render seguinte idêntico não reanuncia');
  assert.equal(FakeEl.current, marker, 'foco intacto');
});
test('combinação listagem×remoção: pasta sai e o erro some dentro da janela — zero anúncios nas duas pontas; volta em erro na saída anuncia uma vez', () => {
  const { view, history, render, marker } = announcerView();

  render(undefined, [PASTA]);
  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 1, 'erro anunciado antes da janela');

  view._listingError = 'Falha ao listar a pasta.';
  render(errK1(MSG1), [PASTA]);
  render(undefined, []);
  assert.equal(history.length, 1, 'dentro da janela nada anuncia (adiamento segue dono)');

  view._listingError = null;
  render(undefined, []);
  assert.equal(history.length, 1, 'saída sem Docs e sem erro: nem remoção nem resolução fantasma');
  assert.ok(!history.some((entry) => entry.includes('erro resolvido')), 'nenhum "erro resolvido" pela remoção dentro da janela');

  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 2, 'volta ainda com erro anuncia uma vez como aparecimento');
  assert.ok(history[1].includes('Docs') && history[1].includes(MSG1), 'anúncio da volta nomeia pasta e message');

  render(errK1(MSG1), [PASTA]);
  assert.equal(history.length, 2, 'render idêntico seguinte não reanuncia');
  assert.equal(FakeEl.current, marker, 'foco intacto na sequência combinada');
});
