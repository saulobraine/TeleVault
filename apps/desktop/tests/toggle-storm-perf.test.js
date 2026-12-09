'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeEl {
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
    const classes = new Set();
    this._classes = classes;
    let classNameValue = '';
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
  focus() {}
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
      activeElement: null,
    },
    window: { addEventListener() {}, innerWidth: 1400, innerHeight: 900, localStorage: { getItem: () => null, setItem() {} } },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  const load = (rel) => vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  load('renderer/modules/dom.js');
  load('renderer/modules/files-helpers.js');
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/files-view.js');
  return { context, dom, byId };
}

function collectText(el) {
  if (!el || typeof el !== 'object') return '';
  return `${el.textContent || ''} ${(el.children || []).map(collectText).join(' ')}`;
}

function countButtons(el, text) {
  if (!el || typeof el !== 'object') return 0;
  const own = el.textContent === text ? 1 : 0;
  return own + (el.children || []).reduce((sum, child) => sum + countButtons(child, text), 0);
}

function makeView(context, dom) {
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._entries = [];
  view._currentDir = '/';
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;
  view._category = 'Todos';
  view._filter = '';
  return view;
}

function chainEntries(count) {
  const entries = [];
  let p = '';
  for (let i = 0; i < count; i += 1) {
    p += `/d${i}`;
    entries.push({ name: `d${i}`, path: p, type: 'dir', size: 0 });
  }
  return entries;
}

test('tempestade de toggle não reconstrói a floresta enquanto pastas/entries são os mesmos arrays', () => {
  const { context, dom, byId } = loadUi();
  const ui = context.TeleVaultUI;
  let builds = 0;
  const original = ui.buildFileFolderTree;
  ui.buildFileFolderTree = (pastas, entries) => { builds += 1; return original(pastas, entries); };

  const entries = chainEntries(300);
  const pasta = { chave: 'kd', path: '/d0', title: 'd0', arquivos: 300, bytes: 1, apagado: false, off: false };
  const view = makeView(context, dom);
  view._lastState = { sync: { pastas: [pasta], pausado: false, rodando: false, marcadas: 0 }, vault: { status: 'desbloqueado' }, mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' } };
  view._entries = entries;
  view._currentDir = '/d0';
  view._expandedFolders = new Set(entries.map((e) => e.path));

  view._renderFolderTree();
  assert.equal(builds, 1, 'primeiro render constrói a floresta uma vez');
  assert.match(collectText(byId('folder-tree')), /d299/, 'cadeia expandida aparece');

  const cb = view._renderCallbacks();
  const midPath = entries[150].path;
  for (let t = 0; t < 10; t += 1) cb.onToggleTreeExpand(midPath);
  assert.equal(builds, 1, `10 toggles não podem reconstruir a floresta (builds=${builds})`);
  assert.match(collectText(byId('folder-tree')), /d299/, 'par de toggles volta ao expandido');

  view._entries = entries.slice();
  view._renderFolderTree();
  assert.equal(builds, 2, 'entries novo (nova listagem) invalida o cache da floresta');
});

test('contagens de pendentes por pasta via mapa pré-computado (sem refiltrar itens por card)', () => {
  const { context, dom, byId } = loadUi();
  const ui = context.TeleVaultUI;
  assert.equal(typeof ui.buildSyncedFolderPendingCounts, 'function', 'helper de contagens pré-computadas existe');

  const itens = [];
  for (let i = 0; i < 3; i += 1) itens.push({ conversa: 'p7', title: 'p7', name: `a${i}.pdf` });
  itens.push({ conversa: 'Outra', title: 'p9', name: 'b.pdf' });
  itens.push({ conversa: 'p7', title: 'p7', name: 'a3.pdf' });
  for (let i = 0; i < 1995; i += 1) itens.push({ conversa: 'zzz', title: 'zzz', name: `z${i}.pdf` });
  const sync = { faltantesSync: { itens, totalFaltantes: itens.length, totalBytes: 1 } };

  const counts = ui.buildSyncedFolderPendingCounts(sync);
  assert.equal(counts.get('p7'), 4, 'item com conversa e title iguais conta uma vez');
  assert.equal(counts.get('p9'), 1, 'match por title conta');
  assert.equal(counts.get('zzz'), 1995);

  const pastas = Array.from({ length: 2000 }, (_, i) => ({
    chave: `k${i}`, path: `/p${i}`, title: `p${i}`, arquivos: 1, bytes: 1, apagado: false, off: false,
  }));
  const view = makeView(context, dom);
  view._lastState = { sync: { ...sync, pastas, pausado: false, rodando: false, marcadas: 0 }, vault: { status: 'desbloqueado' }, mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' } };
  view._currentDir = '/p7';
  view._renderFolderTree();
  const host = byId('folder-tree');
  assert.equal(countButtons(host, 'Pendente'), 2, 'só p7 e p9 pendentes');
  assert.match(collectText(host), /4 itens na fila/, 'subline de p7 com a contagem certa');
});
