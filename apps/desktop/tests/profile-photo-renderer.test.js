'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class MockElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.classes = new Set();
    this.parentElement = null;
    this.classList = {
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
      contains: (name) => this.classes.has(name),
    };
  }

  get firstChild() { return this.children[0] || null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }

  replaceChildren(...children) {
    this.children = children;
    for (const child of children) child.parentElement = this;
  }

  insertBefore(child, reference) {
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    child.parentElement = this;
  }

  querySelector(selector) {
    return selector === 'img' ? this.children.find((child) => child.tagName === 'IMG') || null : null;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
}

test('BrandView exibe a foto no badge e restaura o ícone ao desconectar', () => {
  const avatar = new MockElement('div');
  const fallback = new MockElement('svg');
  const dot = new MockElement('span');
  const userInfo = new MockElement('div');
  avatar.replaceChildren(fallback, dot);
  const ids = new Map([['userInfo', userInfo], ['userDot', dot]]);
  const context = {
    TeleVaultUI: { Formatters: {} },
    document: { createElement: (tagName) => new MockElement(tagName) },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'brand-view.js'), 'utf8'),
    context,
    { filename: 'renderer/modules/brand-view.js' },
  );
  const dom = {
    byId: (id) => ids.get(id) || null,
    query: (selector) => selector === '.sidebar-footer .user-avatar' ? avatar : null,
    setText() {},
  };
  const view = new context.TeleVaultUI.BrandView(dom);
  const photoDataUrl = 'data:image/jpeg;base64,/9j/2Q==';

  view._renderUser({
    status: 'conectado',
    user: { id: '7', name: 'Ada', photoDataUrl },
    telemetry: { dcLabel: 'DC1' },
  });

  const image = avatar.querySelector('img');
  assert.ok(image);
  assert.equal(image.src, photoDataUrl);
  assert.equal(image.getAttribute('aria-hidden'), 'true');
  assert.equal(avatar.classList.contains('has-photo'), true);
  assert.equal(avatar.children[0], image);

  view._renderUser({ status: 'desconectado', user: null, telemetry: {} });
  assert.equal(avatar.querySelector('img'), null);
  assert.equal(avatar.classList.contains('has-photo'), false);
  assert.equal(avatar.children[0], fallback);
});

test('BrandView distinguishes offline and unstable internet from Telegram session status', () => {
  const pill = new MockElement('span');
  const footer = new MockElement('span');
  const ids = new Map([['titlebarStatusPill', pill], ['optionsEngineState', footer]]);
  const context = {
    TeleVaultUI: { Formatters: {} },
    document: { createElement: (tagName) => new MockElement(tagName) },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'brand-view.js'), 'utf8'),
    context,
    { filename: 'renderer/modules/brand-view.js' },
  );
  const dom = { byId: (id) => ids.get(id) || null, query: () => null, setText() {} };
  const view = new context.TeleVaultUI.BrandView(dom);
  const base = { status: 'montado', telemetry: {}, sync: null, semRede: false };

  view._renderBars({ ...base, connectivity: { state: 'offline' } });
  assert.equal(pill.textContent, 'SEM INTERNET · TRANSFERÊNCIAS PAUSADAS');
  assert.equal(pill.classList.contains('offline'), true);
  assert.equal(footer.textContent, 'ESTADO: SEM INTERNET · TRANSFERÊNCIAS PAUSADAS');

  view._renderBars({ ...base, connectivity: { state: 'unstable' } });
  assert.equal(pill.textContent, 'REDE INSTÁVEL · MONITORANDO');
  assert.equal(pill.classList.contains('unstable'), true);
  assert.equal(footer.textContent, 'ESTADO: REDE INSTÁVEL · MONITORANDO');
});
