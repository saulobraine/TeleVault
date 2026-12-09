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
    this.offsetParent = {}; // visível por padrão (inputs hidden zeram no teste)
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
  click() { for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: this }); }
  focus() { FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  closest() { return null; }
  _matches(part) {
    const attrMatch = part.match(/^([a-z]+)\[([a-z-]+)\]$/i);
    if (attrMatch) return this.tagName === attrMatch[1].toUpperCase() && this.attrs.has(attrMatch[2]);
    if (part.startsWith('.')) return this._classes.has(part.slice(1));
    return this.tagName === part.toUpperCase();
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
  querySelector() { return null; }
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

// Monta o modal na ordem do index.html: fechar, escolher arquivos, escolher
// pasta, inputs hidden, cancelar, iniciar (desabilitado sem fila).
function setupModal() {
  const { context, dom, byId } = loadUi();
  const modal = byId('upload-drop-modal');
  modal.classList.add('hidden');
  const closeBtn = byId('btn-close-upload-modal'); closeBtn.tagName = 'BUTTON';
  const pickFiles = byId('btn-pick-upload-files'); pickFiles.tagName = 'BUTTON';
  const pickFolders = byId('btn-pick-upload-folders'); pickFolders.tagName = 'BUTTON';
  const inputFiles = byId('upload-input-files'); inputFiles.tagName = 'INPUT'; inputFiles.offsetParent = null;
  const inputFolders = byId('upload-input-folders'); inputFolders.tagName = 'INPUT'; inputFolders.offsetParent = null;
  const cancelBtn = byId('btn-cancel-upload-modal'); cancelBtn.tagName = 'BUTTON';
  const startBtn = byId('btn-start-upload'); startBtn.tagName = 'BUTTON';
  modal.append(closeBtn, pickFiles, pickFolders, inputFiles, inputFolders, cancelBtn, startBtn);

  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = [];
  view._pendingUploads = [];
  view._toastTimer = null;
  view._bindUploadModalControls();
  return { view, modal, closeBtn, pickFiles, pickFolders, cancelBtn, startBtn };
}

function keydownHandler(modal) {
  return (modal.listeners.get('keydown') || [])[0];
}

function pressTab(modal, shiftKey = false) {
  const handler = keydownHandler(modal);
  assert.equal(typeof handler, 'function', 'modal tem handler de teclado para o trap');
  let prevented = false;
  handler({ key: 'Tab', shiftKey, preventDefault() { prevented = true; } });
  return prevented;
}

test('trap do modal de upload: Tab no último focável volta ao primeiro (desabilitado e hidden pulados)', () => {
  const { view, modal, closeBtn, cancelBtn, startBtn } = setupModal();
  view._openUploadModal();
  assert.equal(startBtn.disabled, true, 'sem fila, iniciar envio nasce desabilitado');
  FakeEl.current = cancelBtn; // último focável visível/habilitado na ordem do modal
  const prevented = pressTab(modal);
  assert.equal(prevented, true, 'Tab na borda é interceptado');
  assert.equal(FakeEl.current, closeBtn, 'foco volta ao primeiro focável do modal');
});

test('trap do modal de upload: Shift+Tab no primeiro focável volta ao último', () => {
  const { view, modal, closeBtn, cancelBtn } = setupModal();
  view._openUploadModal();
  assert.equal(FakeEl.current, closeBtn);
  const prevented = pressTab(modal, true);
  assert.equal(prevented, true, 'Shift+Tab na borda é interceptado');
  assert.equal(FakeEl.current, cancelBtn, 'foco vai ao último focável habilitado visível');
});

test('trap do modal de upload: Tab no meio não é interceptado nem move o foco', () => {
  const { view, modal, pickFiles } = setupModal();
  view._openUploadModal();
  FakeEl.current = pickFiles;
  const prevented = pressTab(modal);
  assert.equal(prevented, false, 'Tab fora das bordas segue o fluxo nativo');
  assert.equal(FakeEl.current, pickFiles, 'handler não move o foco no meio da ordem');
});

test('modal de upload: abrir foca o primeiro focável do modal (padrão atual)', () => {
  const { view, closeBtn } = setupModal();
  view._openUploadModal();
  assert.equal(FakeEl.current, closeBtn, 'foco inicial no primeiro focável (fechar)');
});
