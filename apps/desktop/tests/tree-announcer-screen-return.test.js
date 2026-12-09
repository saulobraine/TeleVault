'use strict';

// Round 30 follow-up probe (independent file): tree announcer pending flush
// vs synchronous screen switch away and back before the flush fires.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

const classObservers = [];
function notifyClassChange(el) {
  for (const entry of classObservers) {
    if (entry.target === el) queueMicrotask(entry.callback);
  }
}

class FakeMutationObserver {
  constructor(callback) { this.callback = callback; this.target = null; }
  observe(target) { this.target = target; classObservers.push(this); }
  disconnect() {
    const index = classObservers.indexOf(this);
    if (index >= 0) classObservers.splice(index, 1);
  }
}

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
    this._ownText = '';
    Object.defineProperty(this, 'textContent', {
      get() { return this._ownText + this.children.map((c) => c.textContent).join(''); },
      set(v) { this._ownText = String(v); },
    });
    this.title = '';
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.open = false;
    this.isConnected = true;
    this._focusCalls = 0;
    this._parent = null;
    this._classes = new Set();
    let classNameValue = '';
    const classes = this._classes;
    Object.defineProperty(this, 'className', {
      get() { return classNameValue; },
      set(v) { classNameValue = String(v); classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((t) => classes.add(t)); },
    });
    this.classList = {
      add: (...tokens) => { tokens.forEach((token) => { classes.add(token); classNameValue = [...classes].join(' '); }); notifyClassChange(this); },
      remove: (...tokens) => { tokens.forEach((token) => { classes.delete(token); classNameValue = [...classes].join(' '); }); notifyClassChange(this); },
      toggle: (token, force) => { const on = force === undefined ? !classes.has(token) : Boolean(force); if (on) classes.add(token); else classes.delete(token); classNameValue = [...classes].join(' '); notifyClassChange(this); return on; },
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
  appendChild(child) { child._parent = this; this.children.push(child); return child; }
  append(...nodes) { for (const n of nodes) { n._parent = this; this.children.push(n); } }
  replaceChildren(...nodes) {
    const old = this.children;
    this.children = [];
    for (const n of nodes) { n._parent = this; this.children.push(n); }
    if (FakeEl.current && old.some((c) => c === FakeEl.current || c.contains(FakeEl.current)) && !this.contains(FakeEl.current)) {
      FakeEl.current = null;
    }
  }
  click() { for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: this }); }
  focus() { this._focusCalls += 1; FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  _matchesSel(sel) {
    if (sel.includes(',')) return sel.split(',').some((part) => this._matchesSel(part.trim()));
    if (sel.startsWith('[')) {
      const attr = sel.slice(1, -1);
      if (attr.startsWith('data-')) return this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] !== undefined;
      return this.attrs.has(attr);
    }
    if (sel.startsWith('.')) return this._classes.has(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) {
    let node = this;
    while (node) {
      if (node._matchesSel(sel)) return node;
      node = node._parent;
    }
    return null;
  }
  getBoundingClientRect() { return { right: 300, bottom: 100, left: 0, top: 0 }; }
  querySelector() { return null; }
  querySelectorAll(selector) {
    const out = [];
    const visit = (el) => { for (const child of el.children) { if (child._matchesSel(selector)) out.push(child); visit(child); } };
    visit(this);
    return out;
  }
}

function walk(el, out = []) {
  out.push(el);
  for (const child of el.children || []) walk(child, out);
  return out;
}

function loadUi() {
  FakeEl.current = null;
  const body = new FakeEl('body');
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
    console, Map, Set, setTimeout, clearTimeout, MutationObserver: FakeMutationObserver,
    setInterval: () => 1, clearInterval: () => {},
    document: {
      body,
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
  Object.defineProperty(context.document, 'activeElement', { get: () => FakeEl.current || body });
  const load = (rel) => vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  load('renderer/modules/dom.js');
  load('renderer/modules/files-helpers.js');
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/files-view.js');
  return { context, dom, byId, body };
}

const DOCS = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3, bytes: 1, apagado: false, off: false };
const FOTOS = { chave: 'k2', path: '/Fotos', title: 'Fotos', arquivos: 5, bytes: 1, apagado: false, off: false };
const ENTRIES = [
  { name: 'Sub1', path: '/Docs/Sub1', type: 'dir', size: 0, mtime: 1 },
  { name: 'Sub2', path: '/Docs/Sub1/Sub2', type: 'dir', size: 0, mtime: 1 },
];

function setup() {
  const loaded = loadUi();
  const view = Object.create(loaded.context.TeleVaultUI.FilesView.prototype);
  view._dom = loaded.dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = ENTRIES;
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;
  const section = new FakeEl('section');
  section.appendChild(loaded.byId('folder-tree'));
  section.appendChild(loaded.byId('folder-error-announcer'));
  section.appendChild(loaded.byId('folder-tree-announcer'));
  loaded.byId('folder-tree').parentElement = section;
  view._bindToolbar();
  return { ...loaded, view, section };
}

function stateWith(pastas, errosPorPasta) {
  return {
    sync: { pastas, pausado: false, rodando: false, marcadas: 0, errosPorPasta },
    vault: { status: 'desbloqueado' },
    mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' },
  };
}

function render(view, pastas, errosPorPasta) {
  view._lastState = stateWith(pastas, errosPorPasta);
  view._renderFolderTree();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const flushTicks = async () => { await tick(); await tick(); await tick(); };

function announcerTracker(el) {
  const writes = [];
  let prev = el.textContent;
  return {
    writes,
    snap() {
      const text = el.textContent;
      if (text !== prev) { writes.push(text); prev = text; }
    },
  };
}

function chevronOf(byId, rowPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.classList.contains('tree-chevron-btn') && el.dataset?.path === rowPath) || null;
}

test('base: gesto de expandir anuncia uma vez apos o flush', async () => {
  const { view, byId } = setup();
  const tracker = announcerTracker(byId('folder-tree-announcer'));
  render(view, [DOCS, FOTOS], undefined);
  const chevron = chevronOf(byId, '/Docs/Sub1');
  assert.ok(chevron, 'chevron de Sub1 montado');
  chevron.click();
  await flushTicks();
  tracker.snap();
  assert.deepEqual(tracker.writes, ['Sub1 expandida.']);
});

test('volta apos flush na ausencia: pendente descartado escondido, so a transicao nova anuncia', async () => {
  const { view, byId, section } = setup();
  const tracker = announcerTracker(byId('folder-tree-announcer'));
  render(view, [DOCS, FOTOS], undefined);
  chevronOf(byId, '/Docs/Sub1').click();
  section.classList.add('hidden');
  await flushTicks();
  tracker.snap();
  assert.deepEqual(tracker.writes, [], 'flush na ausencia nao escreve na regiao escondida');
  section.classList.remove('hidden');
  chevronOf(byId, '/Docs/Sub1').click();
  await flushTicks();
  tracker.snap();
  assert.deepEqual(tracker.writes, ['Sub1 recolhida.'], 'so a transicao do gesto pos-retorno, uma vez');
});

test('retorno antes do flush: nenhum texto velho ressurge ao voltar; so a transicao nova apos o retorno', async () => {
  const { view, byId, section } = setup();
  const tracker = announcerTracker(byId('folder-tree-announcer'));
  render(view, [DOCS, FOTOS], undefined);
  chevronOf(byId, '/Docs/Sub1').click();
  section.classList.add('hidden');
  await Promise.resolve();
  section.classList.remove('hidden');
  await flushTicks();
  tracker.snap();
  assert.deepEqual(tracker.writes, [], 'texto pre-troca nao ressurge quando a tela volta antes do flush');
  chevronOf(byId, '/Docs/Sub1').click();
  await flushTicks();
  tracker.snap();
  assert.deepEqual(tracker.writes, ['Sub1 recolhida.'], 'apos o retorno, so a transicao nova anuncia, uma vez');
});