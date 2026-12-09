'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeEl {
  constructor(id = '') {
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
    const classes = new Set();
    this.classList = {
      add: (...tokens) => tokens.forEach((token) => classes.add(token)),
      remove: (...tokens) => tokens.forEach((token) => classes.delete(token)),
      toggle: (token, force) => { const on = force === undefined ? !classes.has(token) : Boolean(force); if (on) classes.add(token); else classes.delete(token); return on; },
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
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() {}
  focus() {}
  setAttributeNS() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
}

function loadUi() {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeEl(id));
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
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      createDocumentFragment: () => new FakeEl(),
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
  load('renderer/modules/transfers-view.js');
  load('renderer/modules/files-view.js');
  return { context, dom, byId };
}

function makeFilesView() {
  const { context, dom, byId } = loadUi();
  let thumbCalls = 0;
  const view = new context.TeleVaultUI.FilesView({
    dom,
    ipc: {
      call: async () => ({ path: '/Docs', entries: [] }),
      raw: {
        getFileThumbnail: async () => { thumbCalls += 1; return { ok: true, data: { found: false } }; },
        cancelFileThumbnail: () => {},
      },
    },
    toast: { show() {} },
  });
  return { view, byId, thumbCount: () => thumbCalls };
}

const FILES3 = [1, 2, 3].map((i) => ({
  name: `a${i}.pdf`, path: `/Docs/a${i}.pdf`, type: 'file', size: i, mtime: 1000 + i,
}));

test('render: modo lista não renderiza a grade nem dispara thumbnails; trocar para grade renderiza', async () => {
  const { view, byId, thumbCount } = makeFilesView();
  view._entries = FILES3;
  view._currentDir = '/Docs';
  view._setViewMode('list');
  view._renderEntries();
  assert.equal(byId('file-table-body').children.length, 3, 'tabela renderiza as linhas');
  assert.equal(byId('file-grid-body').children.length, 0, 'grade oculta não é renderizada no modo lista');
  assert.equal(thumbCount(), 0, 'nenhum thumbnail disparado no modo lista');
  view._setViewMode('grid');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(byId('file-grid-body').children.length, 3, 'grade renderiza ao trocar de modo');
  assert.equal(thumbCount(), 3, 'thumbnails só no modo grade');
});

test('thumbnails: concorrência limitada a 8 com fila para o restante', async () => {
  const { context, dom, byId } = loadUi();
  const view = new context.TeleVaultUI.FilesView({
    dom,
    ipc: { call: async () => null, raw: {} },
    toast: { show() {} },
  });
  const started = [];
  const resolvers = [];
  view._ipc.raw.getFileThumbnail = (entryPath) => {
    started.push(entryPath);
    return new Promise((resolve) => resolvers.push(resolve));
  };
  view._ipc.raw.cancelFileThumbnail = () => {};
  for (let i = 0; i < 20; i++) {
    view._loadThumbnail({ name: `t${i}.pdf`, path: `/Docs/t${i}.pdf`, type: 'file', size: 1, mtime: 2000 + i }, new FakeEl());
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(started.length, 8, 'no máximo 8 thumbnails em voo');
  resolvers[0]({ ok: true, data: { found: false } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(started.length, 9, 'fila avança ao concluir um');
  view._cancelThumbnailRequests();
  void byId;
});

test('pin em lote: índice por caminho (sem find por item) e contagem só dos encontrados', async () => {
  const { view } = makeFilesView();
  let findCalls = 0;
  const originalFind = view._entries.find.bind(view._entries);
  view._entries = FILES3;
  view._entries.find = (...args) => { findCalls += 1; return originalFind(...args); };
  let actions = 0;
  view._executeContextAction = async () => { actions += 1; };
  const toasts = [];
  view._showFileToast = (message) => toasts.push(message);
  view._selectedPaths = new Set(['/Docs/a1.pdf', '/Docs/sumiu.pdf', '/Docs/a3.pdf']);
  await view._pinSelectedItems();
  assert.equal(findCalls, 0, '_pinSelectedItems não varre _entries com find por item');
  assert.equal(actions, 2, 'só itens encontrados são fixados');
  assert.deepEqual(toasts, ['2 item(ns) marcado(s) para cache offline.']);
});

test('retry de parte sem canal no preload não anuncia sucesso falso', async () => {
  const { context } = loadUi();
  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  const toasts = [];
  view._toast = { show(message, isError) { toasts.push([message, isError]); } };
  view._ipc = {
    raw: {},
    call: async () => { throw new Error('call não deve acontecer sem canal'); },
  };
  await view._retryPart({ id: '7' }, { partIndex: 2, displayNumber: 3 });
  assert.deepEqual(toasts, [['Reenvio de parte indisponível no momento.', true]]);
});

test('retry de parte reflete falha do backend em vez de anunciar sucesso', async () => {
  const { context } = loadUi();
  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  const toasts = [];
  view._toast = { show(message, isError) { toasts.push([message, isError]); } };
  view._ipc = {
    raw: { retentarParteTransferencia: async () => ({}) },
    call: async () => null,
  };
  await view._retryPart({ id: '7' }, { partIndex: 2, displayNumber: 3 });
  assert.deepEqual(toasts, [['Não foi possível solicitar o reenvio da parte.', true]]);
});
