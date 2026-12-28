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
    this.isConnected = true;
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
  click() {}
  focus() {}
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
  load('renderer/modules/sync-renderers.js');
  load('renderer/modules/transfers-view.js');
  load('renderer/modules/files-view.js');
  load('renderer/modules/sync-view.js');
  return { context, dom, byId };
}

function toastRecorder() {
  const shown = [];
  return { shown, show(message, isError) { shown.push({ message: String(message), isError: Boolean(isError) }); } };
}

// Dom whose byId returns null for the file toast element, so _showFileToast
// falls back to the injected toast notifier (observable in the recorder).
function domWithoutFileToast(els) {
  return {
    byId(id) {
      if (id === 'file-action-toast') return null;
      if (!els.has(id)) els.set(id, new FakeEl(id));
      return els.get(id);
    },
    setText() {},
    toggleHidden() {},
    query() { return null; },
    queryAll() { return []; },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('syncNow sem conversa marcada não salva seleção vazia antes de validar', async () => {
  const { context, dom } = loadUi();
  const toast = toastRecorder();
  const calls = [];
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  view._dom = dom;
  view._toast = toast;
  view._store = { state: null };
  view._ipc = { call: async (_btn, method) => { calls.push(method); return {}; }, raw: {} };
  view._chats = [{ key: '1', title: 'Canal', kind: 'grupo', ref: '1', on: false }];

  await view._syncNow();

  assert.ok(!calls.includes('salvarSync'), `salvarSync não pode ser chamado sem seleção (chamadas: ${calls.join(', ')})`);
  assert.ok(toast.shown.some((t) => t.message.includes('Marque pelo menos uma conversa')), 'erro visível pedindo marcar conversa');
});

test('syncNow com conversa marcada salva e sincroniza', async () => {
  const { context, dom } = loadUi();
  const toast = toastRecorder();
  const calls = [];
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  view._dom = dom;
  view._toast = toast;
  view._store = { state: null };
  view._ipc = { call: async (_btn, method) => { calls.push(method); return {}; }, raw: {} };
  view._chats = [{ key: '1', title: 'Canal', kind: 'grupo', ref: '1', on: true }];

  await view._syncNow();

  assert.deepEqual(calls, ['salvarSync', 'sincronizar']);
  assert.ok(toast.shown.some((t) => t.message.includes('Sincronizando')), 'toast de sucesso após sincronizar');
});

test('ação de contexto syncFolder/verifyHash com IPC falhando não anuncia sucesso', async () => {
  const { context } = loadUi();
  const entry = { path: '/Docs/canal', type: 'dir', name: 'canal' };

  for (const [action, falseSuccess] of [['syncFolder', 'Sincronização solicitada'], ['verifyHash', 'Integridade SHA-256 verificada']]) {
    const toast = toastRecorder();
    const view = Object.create(context.TeleVaultUI.FilesView.prototype);
    view._dom = domWithoutFileToast(new Map());
    view._toast = toast;
    view._ipc = { call: async () => null, raw: {} };
    view._toastTimer = null;
    await view._executeContextAction(entry, action);
    assert.ok(!toast.shown.some((t) => t.message.includes(falseSuccess)), `${action}: sucesso falso com IPC falhando: ${JSON.stringify(toast.shown)}`);
  }

  const toast = toastRecorder();
  const okView = Object.create(context.TeleVaultUI.FilesView.prototype);
  okView._dom = domWithoutFileToast(new Map());
  okView._toast = toast;
  okView._ipc = { call: async () => ({}), raw: { fileContextAction: true } };
  okView._toastTimer = null;
  await okView._executeContextAction(entry, 'syncFolder');
  assert.ok(toast.shown.some((t) => t.message.includes('Sincronização solicitada')), 'sucesso anunciado quando o IPC responde');
});

test('ação de contexto via bridge que rejeita vira erro visível, sem unhandled rejection', async () => {
  const { context } = loadUi();
  context.window.televault = { fileContextAction: async () => { throw new Error('ipc down'); } };
  const toast = toastRecorder();
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._dom = domWithoutFileToast(new Map());
  view._toast = toast;
  view._ipc = { call: async () => ({}), raw: {} };
  view._toastTimer = null;

  const entry = { path: '/Docs/a.pdf', type: 'file', name: 'a.pdf' };
  await view._executeContextAction(entry, 'pin');

  assert.ok(toast.shown.some((t) => t.isError), `falha da bridge precisa virar toast de erro: ${JSON.stringify(toast.shown)}`);
  assert.ok(!toast.shown.some((t) => t.message.includes('aplicada')), 'nenhum sucesso falso após rejeição');
});

test('pausar tudo com IPC falhando não anuncia sucesso nem inverte o estado', async () => {
  const { context, dom } = loadUi();
  const toast = toastRecorder();
  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  view._dom = dom;
  view._toast = toast;
  view._store = { state: { activity: [{ id: 7 }] } };
  view._ipc = { call: async () => null, raw: {} };
  view._allPaused = false;
  view._pollState = async () => {};

  await view._togglePauseAll();

  assert.ok(!toast.shown.some((t) => t.message.includes('pausadas')), `sucesso falso: ${JSON.stringify(toast.shown)}`);
  assert.ok(toast.shown.some((t) => t.isError), 'erro visível quando o IPC falha');
  assert.equal(view._allPaused, false, 'estado de pausa não inverte com falha');
});

test('pausar tudo com IPC ok anuncia sucesso e inverte o estado', async () => {
  const { context, dom } = loadUi();
  const toast = toastRecorder();
  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  view._dom = dom;
  view._toast = toast;
  view._store = { state: { activity: [{ id: 7 }] } };
  view._ipc = { call: async () => true, raw: {} };
  view._allPaused = false;
  view._pollState = async () => { view._store.state.activity[0].manualPaused = true; };

  await view._togglePauseAll();

  assert.ok(toast.shown.some((t) => t.message.includes('pausadas')), 'toast de sucesso quando o IPC responde');
  assert.equal(view._isAllPaused(view._pausableItems(view._store.state)), true, 'estado derivado reflete a pausa apos o poll');
});

test('thumbnail: falha transitória do IPC não envenena o cache (retenta na próxima renderização)', async () => {
  const { context } = loadUi();
  let rawCalls = 0;
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._thumbnailCache = new context.TeleVaultUI.ThumbnailResultCache(128);
  view._thumbnailRequests = new Map();
  view._thumbnailActiveCount = 0;
  view._thumbnailQueue = [];
  view._maxConcurrentThumbnails = 8;
  view._thumbnailSequence = 0;
  view._ipc = {
    raw: {
      getFileThumbnail: async () => {
        rawCalls += 1;
        if (rawCalls === 1) throw new Error('ipc down');
        return { ok: true, data: { found: true, dataUrl: 'data:image/png;base64,AA', version: 'v1' } };
      },
      cancelFileThumbnail: () => {},
    },
  };
  const entry = { path: '/Docs/a.png', type: 'file', name: 'a.png', thumbnailVersion: 'v1' };

  const first = new FakeEl();
  view._loadThumbnail(entry, first);
  await tick(); await tick();
  assert.equal(rawCalls, 1);

  const second = new FakeEl();
  view._loadThumbnail(entry, second);
  await tick(); await tick();

  assert.equal(rawCalls, 2, 'segunda renderização retenta o IPC após falha transitória');
  assert.equal(second.children.length, 1, 'thumbnail aplicado ao alvo na retentativa');
});
