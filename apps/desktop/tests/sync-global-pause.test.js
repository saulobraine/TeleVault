'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function preloadChannels() {
  const source = fs.readFileSync(path.join(ROOT, 'preload.ts'), 'utf8');
  const match = source.match(/INVOKE_CHANNELS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(match, 'INVOKE_CHANNELS presente no preload');
  return [...match[1].matchAll(/'([A-Za-z0-9]+)'/g)].map((entry) => entry[1]);
}

test('(a) preload expõe pausarPasta e definirPausaGlobal nos canais', () => {
  const channels = preloadChannels();
  assert.ok(channels.includes('pausarPasta'), 'pausarPasta na lista do preload');
  assert.ok(channels.includes('definirPausaGlobal'), 'definirPausaGlobal na lista do preload');
  assert.ok(channels.includes('reativarPasta'), 'reativarPasta segue na lista');
});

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
  click() { if (typeof this.onclick === 'function') this.onclick(); }
}

function loadDomModule() {
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    document: {
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
    },
    window: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'dom.js'), 'utf8'), context, { filename: 'dom.js' });
  return context;
}

test('(c) pausa pelo card atravessa os canais do preload sem método inválido', async () => {
  const context = loadDomModule();
  const calls = [];
  const api = {};
  for (const channel of preloadChannels()) {
    api[channel] = async (...args) => {
      calls.push([channel, ...args]);
      return { ok: true, data: { canal: channel } };
    };
  }
  const toastCalls = [];
  const client = new context.TeleVaultUI.IpcClient(
    api,
    { clearInlineError() {}, showInlineError() {} },
    { show(message, isError) { toastCalls.push([message, isError]); } },
  );
  const paused = await client.call(null, 'pausarPasta', 'k1');
  const globalPause = await client.call(null, 'definirPausaGlobal', true);
  assert.equal(paused.canal, 'pausarPasta');
  assert.equal(globalPause.canal, 'definirPausaGlobal');
  assert.deepEqual(calls, [['pausarPasta', 'k1'], ['definirPausaGlobal', true]]);
  assert.deepEqual(toastCalls, [], 'nenhum toast de método inválido');
});

function loadSyncView() {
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
  const calls = [];
  const ipc = {
    call: async (btn, method, ...args) => {
      calls.push([method, ...args]);
      return { ok: true };
    },
    raw: { abrirUnidade: async () => ({ ok: true }) },
  };
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    document: {
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
    },
    window: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'dom.js'), 'utf8'), context, { filename: 'dom.js' });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'sync-view.js'), 'utf8'), context, { filename: 'sync-view.js' });
  const view = new context.TeleVaultUI.SyncView({ dom, ipc, toast: { show() {} }, store: null });
  return { view, byId, calls };
}

test('(b) toggle Pausar sincronização reflete syncInfo.pausado e chama definirPausaGlobal', async () => {
  const { view, byId, calls } = loadSyncView();
  view.bind();
  const base = { rodando: false, progresso: null, ultimo: null, marcadas: 0, auto: false, pastas: [], faltantesSync: null };
  view._renderSyncStatus({ ...base, pausado: true });
  assert.equal(byId('optSyncPause').checked, true, 'toggle marcado quando syncInfo.pausado');
  view._renderSyncStatus({ ...base, pausado: false });
  assert.equal(byId('optSyncPause').checked, false, 'toggle desmarcado quando syncInfo destravado');
  const chk = byId('optSyncPause');
  assert.equal(typeof chk.onchange, 'function', 'bind registra onchange do toggle');
  chk.checked = true;
  chk.onchange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls.filter((call) => call[0] === 'definirPausaGlobal'), [['definirPausaGlobal', true]]);
});
