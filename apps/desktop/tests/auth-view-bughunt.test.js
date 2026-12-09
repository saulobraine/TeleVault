'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/auth-view.js'), 'utf8');

function makeElement(id) {
  const classes = new Set();
  const el = {
    id,
    textContent: '',
    value: '',
    dataset: {},
    attrs: {},
    listeners: {},
    onclick: null,
    classList: {
      toggle(cls, force) {
        const on = force === undefined ? !classes.has(cls) : !!force;
        if (on) classes.add(cls); else classes.delete(cls);
        return on;
      },
      contains: (cls) => classes.has(cls),
      add: (cls) => classes.add(cls),
      remove: (cls) => classes.delete(cls),
    },
    setAttribute(name, value) { el.attrs[name] = value; },
    removeAttribute(name) { delete el.attrs[name]; },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    click() {
      if (el.onclick) el.onclick();
      for (const fn of el.listeners.click || []) fn({});
    },
    focus() {},
  };
  return el;
}

function makeTab(aba) {
  const tab = makeElement(`tab-${aba || 'sem-aba'}`);
  if (aba !== undefined) tab.dataset.aba = aba;
  return tab;
}

function makeView({ missing = new Set(), qrIniciarImpl, tabs } = {}) {
  const elements = new Map();
  const getEl = (id) => {
    if (missing.has(id)) return null;
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const tabList = tabs || [makeTab('qr'), makeTab('tel')];
  const dom = {
    byId: (id) => getEl(id),
    setText: (id, text) => { const el = getEl(id); if (el) el.textContent = text; },
    toggleHidden: (id, hidden) => { const el = getEl(id); if (el) el.classList.toggle('hidden', hidden); },
    queryAll: (selector) => (selector === '.login-tab' ? tabList : []),
    query: () => null,
  };
  const ipc = {
    call: async () => true,
    raw: {
      qrIniciar: qrIniciarImpl || (async () => {}),
      qrCancelar: async () => {},
      stopReconnect: async () => {},
    },
  };
  const store = { isLoggedIn: () => false, showScreen: () => {}, state: null };
  const context = {
    TeleVaultUI: {},
    console, setTimeout, clearTimeout, setInterval, clearInterval, Map, Set,
  };
  vm.runInNewContext(source, context, { filename: 'auth-view.js' });
  const view = new context.TeleVaultUI.AuthView({ dom, ipc, toast: { show: () => {} }, store });
  return { view, elements, getEl, tabList };
}

const baseState = (overrides = {}) => ({ status: 'desconectado', hasApi: true, telemetry: {}, ...overrides });

test('codeHint nunca exibe "undefined" quando o estado nao traz telefone', () => {
  const { view, getEl } = makeView();
  view.render(baseState({ status: 'aguardando-codigo' }));
  assert.doesNotMatch(getEl('codeHint').textContent, /undefined/);
  view._stopQrCountdown();
});

test('qrIniciar rejeitado nao trava o pedido de QR: o proximo render tenta de novo', async () => {
  let calls = 0;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { view } = makeView({
      qrIniciarImpl: () => { calls += 1; return Promise.reject(new Error('boom')); },
    });
    view.render(baseState());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    view.render(baseState());
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 2, 'segunda renderizacao deveria retentar o QR apos a rejeicao');
    view._stopQrCountdown();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('tab sem data-aba nao apaga a aba ativa nem esconde os dois fluxos de login', () => {
  const emptyTab = makeTab(undefined);
  const { view, getEl } = makeView({ tabs: [emptyTab, makeTab('tel')] });
  view.bind();
  emptyTab.click();
  view.render(baseState());
  assert.equal(getEl('stepQr').classList.contains('hidden'), false, 'stepQr deveria seguir visivel na aba qr');
  view._stopQrCountdown();
});

test('clique no toggle da API nao lanca quando #apiSecBody esta ausente', () => {
  const { view, getEl } = makeView({ missing: new Set(['apiSecBody']) });
  view.bind();
  const toggleBtn = getEl('btnToggleApiSec');
  assert.doesNotThrow(() => toggleBtn.click());
  view._stopQrCountdown();
});
