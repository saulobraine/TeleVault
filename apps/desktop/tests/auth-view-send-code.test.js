'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.focused = false;
    this.listeners = new Map();
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  focus() { this.focused = true; }
}

function loadAuthView() {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement(id));
    return elements.get(id);
  };
  const dom = {
    byId,
    setText(id, value) { byId(id).textContent = String(value); },
    toggleHidden() {},
    query() { return null; },
    queryAll() { return []; },
  };
  const context = {
    console,
    setTimeout(callback) { callback(); return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    document: { createElement() { return new FakeElement(); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/modules/auth-view.js'), 'utf8'), context, { filename: 'auth-view.js' });
  const calls = [];
  const view = new context.TeleVaultUI.AuthView({
    dom,
    ipc: { call: async (button, method, ...args) => { calls.push({ button, method, args }); return true; }, raw: { openTelegramTwoStepHelp: async () => { calls.push({ method: 'openTelegramTwoStepHelp', args: [] }); return { ok: true, data: { opened: true } }; } } },
    toast: { show() {} },
    store: { state: null, isLoggedIn: () => false, showScreen() {} },
  });
  return { view, byId, calls };
}

test('Enviar Código normaliza o telefone, invoca enviarCodigo e move foco para o campo do código', async () => {
  const { view, byId, calls } = loadAuthView();
  byId('phoneInput').value = '(11) 98765-4321';
  await view._sendCode();
  assert.equal(byId('phoneInput').value, '+5511987654321');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'enviarCodigo');
  assert.deepEqual(calls[0].args, ['+5511987654321']);
  assert.equal(calls[0].button, byId('btnSendCode'));
  assert.equal(byId('codeInput').focused, true);
});

test('ajuda 2FA abre o canal IPC de documentação oficial do Telegram', async () => {
  const { view, byId, calls } = loadAuthView();
  view.bind();
  const handler = byId('btnTwoStepHelp').listeners.get('click')[0];
  handler();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'openTelegramTwoStepHelp');
  assert.deepEqual(calls[0].args, []);
});

test('normalização de telefone preserva prefixo internacional e remove prefixo de discagem 00', () => {
  const { view } = loadAuthView();
  assert.equal(view.constructor.normalizePhone('00 44 20 7946 0958'), '+442079460958');
  assert.equal(view.constructor.normalizePhone('+1 (415) 555-0132'), '+14155550132');
  assert.equal(view.constructor.normalizePhone('11987654321'), '+5511987654321');
});
