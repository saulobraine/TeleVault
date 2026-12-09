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
  click() { for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: this }); }
  focus() { FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  closest() { return null; }
  getBoundingClientRect() { return { right: 300, bottom: 100, left: 0, top: 0 }; }
  _matches(selector) {
    if (selector.startsWith('.')) return this._classes.has(selector.slice(1));
    return this.tagName === selector.toUpperCase();
  }
  querySelector(selector) {
    let found = null;
    const visit = (el) => {
      for (const child of el.children) {
        if (found) return;
        if (child._matches(selector)) { found = child; return; }
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const visit = (el) => {
      for (const child of el.children) {
        if (parts.some((part) => child._matches(part))) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function walk(el, out = []) {
  out.push(el);
  for (const child of el.children || []) walk(child, out);
  return out;
}

function collectText(el) {
  if (!el || typeof el !== 'object') return '';
  return `${el.textContent || ''} ${(el.children || []).map(collectText).join(' ')}`;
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

function makeView(context, dom) {
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/';
  view._entries = [];
  view._pendingUploads = [];
  view._toastTimer = null;
  view._selectedPaths = new Set();
  view._expandedFolders = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;
  return view;
}

const NODES = [
  {
    name: 'd0', path: '/d0', count: 0, children: [
      { name: 'd1', path: '/d0/d1', count: 0, children: [
        { name: 'd2', path: '/d0/d1/d2', count: 0, children: [] },
      ] },
    ],
  },
  { name: 'e1', path: '/e1', count: 0, children: [] },
];

function treeCallbacks(expanded, toggled) {
  return {
    isExpanded: (p) => expanded.has(p),
    isSelected: () => false,
    onNavigate() {},
    onToggleTreeExpand: (p) => { toggled.push(p); },
    onToggleSelect() {},
    onOpenContextMenu() {},
    onExecuteAction() {},
  };
}

function rowButtons(host) {
  return walk(host).filter((el) => el.tagName === 'BUTTON');
}

function buttonLabel(btn) {
  return btn._classes.has('tree-chevron-btn') ? `chev:${btn.dataset.path}` : `name:${collectText(btn).trim()}`;
}

test('árvore: ordem de tab é a visual (pai antes dos filhos) e chevron carrega o path da linha', () => {
  const { context, dom, byId } = loadUi();
  const view = makeView(context, dom);
  const host = byId('folder-tree');
  const expanded = new Set(['/d0', '/d0/d1']);
  context.TeleVaultUI.renderFileTreeNodes(host, NODES, '/', treeCallbacks(expanded, []));
  const labels = rowButtons(host).map(buttonLabel);
  assert.deepEqual(labels, ['chev:/d0', 'name:d0', 'chev:/d0/d1', 'name:d1', 'name:d2', 'name:e1']);
  for (const btn of rowButtons(host)) assert.equal(btn.type, 'button', 'botões nativos: Enter/Espaço ativam pelo UA');
});

test('árvore: setas movem o foco entre linhas; Direita expande e Esquerda recolhe a linha focada', () => {
  const { context, dom, byId } = loadUi();
  const view = makeView(context, dom);
  view._bindFiltersAndCache();
  const host = byId('folder-tree');
  const toggled = [];
  const expanded = new Set(['/d0']);
  context.TeleVaultUI.renderFileTreeNodes(host, NODES, '/', treeCallbacks(expanded, toggled));

  const keydownHandler = (host.listeners.get('keydown') || [])[0];
  assert.equal(typeof keydownHandler, 'function', 'container da árvore tem handler de teclado');
  const press = (key) => keydownHandler({ key, preventDefault() {} });

  const buttons = rowButtons(host);
  const nameD0 = buttons.find((b) => buttonLabel(b) === 'name:d0');
  const nameD1 = buttons.find((b) => buttonLabel(b) === 'name:d1');
  FakeEl.current = nameD0;
  press('ArrowDown');
  assert.equal(FakeEl.current, buttons.find((b) => buttonLabel(b) === 'chev:/d0/d1'), 'seta para baixo avança para a próxima linha');
  press('ArrowDown');
  assert.equal(FakeEl.current, nameD1);
  press('ArrowUp');
  assert.equal(FakeEl.current, buttons.find((b) => buttonLabel(b) === 'chev:/d0/d1'), 'seta para cima volta');

  // d0/d1 está recolhido (só /d0 expandido): Direita sobre a linha expande.
  FakeEl.current = nameD1;
  press('ArrowRight');
  assert.deepEqual(toggled, ['/d0/d1'], 'Direita expande a linha focada via chevron');

  // Esquerda sobre linha expandida recolhe.
  toggled.length = 0;
  expanded.add('/d0/d1');
  host.replaceChildren();
  context.TeleVaultUI.renderFileTreeNodes(host, NODES, '/', treeCallbacks(expanded, toggled));
  FakeEl.current = rowButtons(host).find((b) => buttonLabel(b) === 'name:d1');
  press('ArrowLeft');
  assert.deepEqual(toggled, ['/d0/d1'], 'Esquerda recolhe a linha focada via chevron');
});

test('menu de contexto: abrir move o foco ao primeiro item e setas circulam entre itens', () => {
  const { context, dom, byId } = loadUi();
  const view = makeView(context, dom);
  view._bindFiltersAndCache();
  const trigger = new FakeEl('button');
  const entry = { name: 'a.pdf', path: '/Docs/a.pdf', type: 'file', size: 10, cached: false };
  const event = { preventDefault() {}, stopPropagation() {}, currentTarget: trigger, clientX: 120, clientY: 120 };
  view._openContextMenu(event, entry, false);

  const menu = byId('file-context-menu');
  const items = walk(menu).filter((el) => el.tagName === 'BUTTON');
  assert.ok(items.length >= 2, 'itens do menu montados');
  assert.equal(FakeEl.current, items[0], 'abrir move o foco ao primeiro item');

  const keydownHandler = (menu.listeners.get('keydown') || [])[0];
  assert.equal(typeof keydownHandler, 'function', 'menu tem handler de teclado para setas');
  const press = (key) => keydownHandler({ key, preventDefault() {} });
  press('ArrowDown');
  assert.equal(FakeEl.current, items[1], 'seta para baixo vai ao próximo item');
  press('ArrowUp');
  assert.equal(FakeEl.current, items[0], 'seta para cima volta ao anterior');
});

test('foco visível: switches e checkboxes de arquivo/chat têm :focus-visible com outline do token', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer/style.css'), 'utf8');
  const switchRule = css.match(/\.switch-row-base\s+input\[type="checkbox"\]:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(switchRule, 'regra de foco para switches existe');
  assert.match(switchRule[1], /outline:\s*2px solid var\(--ciano-container\)/);
  const fileChkRule = css.match(/\.file-select-chk:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(fileChkRule, 'regra de foco para checkbox de seleção de arquivo existe');
  assert.match(fileChkRule[1], /outline:\s*2px solid var\(--ciano-container\)/);
  const chatChkRule = css.match(/\.chat-item\s+input:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(chatChkRule, 'regra de foco para checkbox de conversa existe');
  assert.match(chatChkRule[1], /outline:\s*2px solid var\(--ciano-container\)/);
});
