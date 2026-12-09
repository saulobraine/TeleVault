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
    this._showModalCalls = 0;
    this._closeCalls = 0;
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
  focus() { this._focusCalls += 1; FakeEl.current = this; }
  showModal() { this._showModalCalls += 1; this.open = true; }
  close() { this._closeCalls += 1; this.open = false; }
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

function makeView(dom) {
  const { context } = loadUi();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._pendingUploads = [];
  view._toastTimer = null;
  return { view, context };
}

test('diálogo de sync é <dialog> nativo aberto via showModal (trap/Esc do UA) e fecha via close()', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.match(html, /<dialog id="drive-sync-dialog"/, 'drive-sync-dialog é elemento <dialog> nativo');
  assert.match(html, /<dialog id="folder-wizard-dialog"/, 'folder-wizard-dialog é elemento <dialog> nativo');

  const { dom, byId } = loadUi();
  const { view } = makeView(dom);
  const dialog = byId('drive-sync-dialog');
  view._driveSyncJobActive = false;
  view._openDriveSyncDialog({ kind: 'all' });
  assert.equal(dialog._showModalCalls, 1, 'showModal chamado na abertura');
  assert.equal(dialog.open, true);
  view._closeDriveSyncDialog();
  assert.equal(dialog._closeCalls, 1, 'close() chamado no fechar sem job');
  assert.equal(dialog.open, false);
});

test('linha de nova pasta: fechar devolve o foco ao botão que abriu', () => {
  const { dom, byId } = loadUi();
  const { view } = makeView(dom);
  byId('inp-new-folder').value = 'MinhaPasta';

  view._toggleCreateFolderRow(true);
  assert.equal(FakeEl.current, byId('inp-new-folder'), 'abrir foca o input');

  view._toggleCreateFolderRow(false);
  assert.equal(FakeEl.current, byId('btn-create-folder'), 'fechar devolve o foco ao botão +');
});

test('menu de contexto: Esc com foco dentro do menu devolve o foco ao botão chamador', () => {
  const { dom, byId } = loadUi();
  const { view } = makeView(dom);
  const trigger = new FakeEl('button');
  const entry = { name: 'a.pdf', path: '/Docs/a.pdf', type: 'file', size: 10, cached: false };
  const event = {
    preventDefault() {}, stopPropagation() {},
    currentTarget: trigger, clientX: 120, clientY: 120,
  };
  view._openContextMenu(event, entry, false);

  const menu = byId('file-context-menu');
  const items = walk(menu).filter((el) => el.tagName === 'BUTTON');
  assert.ok(items.length > 0, 'itens do menu montados');
  FakeEl.current = items[0];
  const focusCallsBefore = trigger._focusCalls;

  view._closeContextMenu();
  assert.equal(FakeEl.current, trigger, 'foco volta ao botão chamador');
  assert.equal(trigger._focusCalls, focusCallsBefore + 1);

  // Fechar com foco fora do menu não rouba foco.
  const other = new FakeEl('button');
  view._openContextMenu(event, entry, false);
  FakeEl.current = other;
  const calls2 = trigger._focusCalls;
  view._closeContextMenu();
  assert.equal(FakeEl.current, other, 'fechar sem foco no menu não move o foco');
  assert.equal(trigger._focusCalls, calls2);
});

test('modal de upload: fechar devolve o foco ao botão de abertura (sem roubar foco se já oculto)', () => {
  const { dom, byId } = loadUi();
  const { view } = makeView(dom);

  view._openUploadModal();

  view._closeUploadModal();
  assert.equal(FakeEl.current, byId('btn-open-upload'), 'fechar devolve o foco ao botão de abertura');

  const calls = byId('btn-open-upload')._focusCalls;
  view._closeUploadModal();
  assert.equal(byId('btn-open-upload')._focusCalls, calls, 'fechar modal já oculto (Esc global) não rouba foco');
});
