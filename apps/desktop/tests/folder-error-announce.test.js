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
  focus() { FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  closest() { return null; }
  getBoundingClientRect() { return { right: 300, bottom: 100, left: 0, top: 0 }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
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
const MESSAGE = 'Falha ao sincronizar a pasta.';

function stateWith(errosPorPasta) {
  return {
    sync: { pastas: [PASTA], pausado: false, rodando: false, marcadas: 0, errosPorPasta },
    vault: { status: 'desbloqueado' },
    mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' },
  };
}

function setup() {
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
  let writes = 0;
  let value = '';
  Object.defineProperty(announcer, 'textContent', {
    get() { return value; },
    set(v) { writes += 1; value = String(v); },
  });
  return { view, byId, announcer, writes: () => writes };
}

function render(view, errosPorPasta) {
  view._lastState = stateWith(errosPorPasta);
  view._renderFolderTree();
}

test('anúncio de erro: snapshot que ganha errosPorPasta anuncia a message do catálogo verbatim', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.match(html, /id="folder-error-announcer"[^>]*aria-live="polite"/, 'região aria-live persistente fora do host re-renderizado');

  const { view, announcer } = setup();
  render(view, undefined);
  render(view, { k1: { code: 'job-failed', message: MESSAGE, at: 1, count: 2 } });
  assert.ok(announcer.textContent.includes('Docs'), `anúncio nomeia a pasta: ${announcer.textContent}`);
  assert.ok(announcer.textContent.includes(MESSAGE), 'message do catálogo verbatim no anúncio');
  assert.ok(!announcer.textContent.includes('job-failed'), 'code nunca vira texto anunciado');
});

test('anúncio de erro: limpeza anuncia sem mover o foco', () => {
  const { view, byId, announcer } = setup();
  render(view, undefined);
  render(view, { k1: { code: 'job-failed', message: MESSAGE, at: 1, count: 2 } });
  assert.ok(announcer.textContent.includes(MESSAGE));

  const focused = byId('btn-create-folder');
  FakeEl.current = focused;
  render(view, undefined);
  assert.ok(announcer.textContent.includes('erro resolvido'), `limpeza anunciada: ${announcer.textContent}`);
  assert.ok(!announcer.textContent.includes(MESSAGE), 'message antiga sai do anúncio');
  assert.equal(FakeEl.current, focused, 'foco não foi roubado pela limpeza');
});

test('anúncio de erro: snapshot idêntico não reanuncia', () => {
  const { view, announcer, writes } = setup();
  render(view, undefined);
  render(view, { k1: { code: 'job-failed', message: MESSAGE, at: 1, count: 2 } });
  const afterFirst = writes();
  assert.equal(afterFirst, 1, 'primeira transição escreve uma vez');
  render(view, { k1: { code: 'job-failed', message: MESSAGE, at: 1, count: 2 } });
  assert.equal(writes(), afterFirst, 'sem transição, nenhuma escrita no announcer');
});

test('anúncio de erro: primeira renderização com erro não anuncia (card mostra visualmente)', () => {
  const { view, byId, announcer, writes } = setup();
  render(view, { k1: { code: 'job-failed', message: MESSAGE, at: 1, count: 2 } });
  assert.equal(writes(), 0, 'sem snapshot anterior, nada é anunciado');
  assert.equal(announcer.textContent, '');
  const collect = (el) => `${el.textContent || ''} ${(el.children || []).map(collect).join(' ')}`;
  assert.ok(collect(byId('folder-tree')).includes(MESSAGE), 'card continua mostrando a message');
});
