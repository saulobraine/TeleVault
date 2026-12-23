'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const prototype = fs.readFileSync(path.join(ROOT, 'prototypes/drive-sync-navigation-f1/index.html'), 'utf8');

test('os 12 inputs do protótipo F1 têm identidade e nomes acessíveis sem aria-hidden', () => {
  const expected = [
    'f1-table-select-dev', 'f1-table-select-contracts', 'f1-table-select-demo', 'f1-table-select-invoice',
    'f1-grid-select-dev', 'f1-grid-select-screenshot', 'f1-grid-select-demo', 'f1-grid-select-invoice',
    'f1-wizard-channel-new', 'f1-wizard-channel-existing', 'f1-wizard-mode-placeholders', 'f1-wizard-mode-materialize',
  ];
  for (const id of expected) {
    const match = prototype.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'));
    assert.ok(match, 'input semântico presente: ' + id);
    assert.match(match[0], /aria-label="[^"]+"/, 'nome acessível presente: ' + id);
    assert.doesNotMatch(match[0], /aria-hidden/);
  }
  assert.equal((prototype.match(/<input[^>]*type="checkbox"[^>]*>/g) || []).length, 8);
  assert.equal((prototype.match(/<input[^>]*type="radio"[^>]*>/g) || []).length, 4);
});

test('produção implementa seleção por data-select-path e mudança dos quatro radios do wizard', () => {
  const renderers = fs.readFileSync(path.join(ROOT, 'renderer/modules/files-renderers.ts'), 'utf8');
  const filesView = fs.readFileSync(path.join(ROOT, 'renderer/modules/files-view.ts'), 'utf8');
  assert.ok(renderers.includes("setAttribute('data-select-path', entry.path)"));
  assert.ok(renderers.includes("setAttribute('aria-label',"));
  assert.ok(renderers.includes('onToggleSelect(entry.path, chk.checked)'));
  for (const id of ['wizard-channel-new-radio', 'wizard-channel-existing-radio', 'wizard-mode-placeholders-radio', 'wizard-mode-materialize-radio']) {
    assert.ok(filesView.includes("'" + id + "'"), 'radio de produção mapeado: ' + id);
  }
  assert.ok(filesView.includes("radioId of ['wizard-channel-new-radio'"));
  assert.ok(filesView.includes("this._refreshFolderWizard()"));
});

test('seleção da lista e grade compartilha checkbox acessível e callback de seleção', () => {
  class FakeEl {
    constructor(tag = 'div') { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = new Map(); this.listeners = new Map(); this.dataset = {}; this.classList = { add() {}, toggle() {} }; }
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.children.push(node); return node; }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    getAttribute(name) { return this.attrs.get(name) ?? null; }
    addEventListener(type, handler) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(handler); }
  }
  const context = {
    console, Map, Set,
    document: { createElement: (tag) => new FakeEl(tag), createElementNS: (_ns, tag) => new FakeEl(tag) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/modules/files-helpers.js'), 'utf8'), context);
  context.TeleVaultUI.Formatters = { bytes: (value) => String(value), shortDate: () => '' };
  context.TeleVaultUI.Icons = new Proxy({}, { get: () => () => new FakeEl('svg') });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/modules/files-renderers.js'), 'utf8'), context);
  const entry = { name: 'demo.txt', path: '/Docs/demo.txt', type: 'file', size: 10, mtime: null, cached: false, cipher: 'AES-256-GCM' };
  const selected = [];
  const callbacks = {
    isSelected: () => false, isExpanded: () => false, onNavigate() {}, onOpenFile() {},
    onToggleSelect: (itemPath, checked) => selected.push([itemPath, checked]),
    onToggleTreeExpand() {}, onOpenContextMenu() {}, onExecuteAction() {},
  };
  const findCheckbox = (node) => {
    if (node.tagName === 'INPUT' && node.type === 'checkbox') return node;
    for (const child of node.children || []) { const found = findCheckbox(child); if (found) return found; }
    return null;
  };
  for (const render of [
    (host) => context.TeleVaultUI.renderFileTableRows(host, [entry], '', callbacks),
    (host) => context.TeleVaultUI.renderFileGridCards(host, [entry], callbacks),
  ]) {
    const host = new FakeEl('div');
    render(host);
    const checkbox = findCheckbox(host);
    assert.ok(checkbox, 'checkbox presente nos dois modos');
    assert.equal(checkbox.getAttribute('data-select-path'), entry.path);
    assert.equal(checkbox.getAttribute('aria-label'), 'Selecionar demo.txt');
    checkbox.checked = true;
    checkbox.listeners.get('change')[0]();
  }
  assert.deepEqual(selected, [['/Docs/demo.txt', true], ['/Docs/demo.txt', true]]);
});
