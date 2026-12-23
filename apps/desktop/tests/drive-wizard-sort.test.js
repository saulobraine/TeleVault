'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HELPERS_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'files-helpers.js'), 'utf8');
const FILES_VIEW_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'files-view.js'), 'utf8');

function loadHelpers() {
  const context = { console, Map, Set };
  vm.runInNewContext(HELPERS_JS, context, { filename: 'files-helpers.js' });
  return context.TeleVaultUI;
}

test('wizard: deriva nome da pasta do caminho local e valida caminho absoluto', () => {
  const ui = loadHelpers();
  assert.equal(ui.deriveWizardFolderName('D:\\Documentos\\Fiscais'), 'Fiscais');
  assert.equal(ui.deriveWizardFolderName('D:\\Documentos\\Fiscais\\'), 'Fiscais');
  assert.equal(ui.deriveWizardFolderName('/home/user/Docs'), 'Docs');
  assert.equal(ui.deriveWizardFolderName('C:\\'), '');
  assert.equal(ui.deriveWizardFolderName(''), '');
  assert.equal(ui.isWizardLocalPathValid('D:\\Docs'), true);
  assert.equal(ui.isWizardLocalPathValid('\\\\srv\\share\\Docs'), true);
  assert.equal(ui.isWizardLocalPathValid('/home/user/Docs'), true);
  assert.equal(ui.isWizardLocalPathValid('a/b'), true);
  assert.equal(ui.isWizardLocalPathValid('Documentos'), false);
  assert.equal(ui.isWizardLocalPathValid(''), false);
  assert.equal(ui.isWizardLocalPathValid('   '), false);
});

test('sort: nome com pastas primeiro, tamanho numérico e estado por precedência', () => {
  const ui = loadHelpers();
  const entries = [
    { name: 'b.pdf', path: '/b.pdf', type: 'file', size: 20, state: 'pending' },
    { name: 'Zeta', path: '/Zeta', type: 'dir', size: 0 },
    { name: 'a.pdf', path: '/a.pdf', type: 'file', size: 10, state: 'error' },
    { name: 'Alpha', path: '/Alpha', type: 'dir', size: 0 },
    { name: 'c.pdf', path: '/c.pdf', type: 'file', size: 30, state: 'pinned' },
  ];
  const originalOrder = entries.map((entry) => entry.name);
  assert.equal(JSON.stringify(ui.sortDriveEntries(entries, 'name', 'asc').map((e) => e.name)), JSON.stringify(['Alpha', 'Zeta', 'a.pdf', 'b.pdf', 'c.pdf']));
  assert.equal(JSON.stringify(ui.sortDriveEntries(entries, 'name', 'desc').map((e) => e.name)), JSON.stringify(['Zeta', 'Alpha', 'c.pdf', 'b.pdf', 'a.pdf']));
  assert.equal(JSON.stringify(ui.sortDriveEntries(entries, 'size', 'desc').map((e) => e.name)), JSON.stringify(['Alpha', 'Zeta', 'c.pdf', 'b.pdf', 'a.pdf']));
  assert.equal(JSON.stringify(ui.sortDriveEntries(entries, 'state', 'asc').map((e) => e.name)), JSON.stringify(['Alpha', 'Zeta', 'a.pdf', 'b.pdf', 'c.pdf']));
  assert.equal(JSON.stringify(ui.sortDriveEntries(entries, 'state', 'desc').map((e) => e.name)), JSON.stringify(['Alpha', 'Zeta', 'c.pdf', 'b.pdf', 'a.pdf']));
  assert.deepEqual(entries.map((entry) => entry.name), originalOrder, 'entrada não é mutada');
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
    this.open = false;
    this.closeCalls = 0;
    this.focusCalls = 0;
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
  close() { this.open = false; this.closeCalls += 1; }
  click() {}
  focus() { this.focusCalls += 1; }
}

function loadFilesView({ storage = new Map() } = {}) {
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
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
  };
  const ipcCalls = [];
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    document: {
      createElement: () => new FakeEl(),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, innerWidth: 1200, innerHeight: 800, localStorage },
  };
  vm.runInNewContext(HELPERS_JS, context, { filename: 'files-helpers.js' });
  context.TeleVaultUI.Formatters = { bytes: (value) => `${value} B`, shortDate: () => '' };
  vm.runInNewContext(FILES_VIEW_JS, context, { filename: 'files-view.js' });
  const view = new context.TeleVaultUI.FilesView({
    dom,
    ipc: {
      call: async (btn, method, ...args) => {
        ipcCalls.push([method, ...args]);
        return method === 'criarCanalPasta' ? { path: '/Fiscais', title: 'Fiscais' } : { ok: true };
      },
      raw: {},
    },
    toast: { show() {} },
  });
  return { view, byId, storage, ipcCalls };
}

test('persistência: trocar para grade grava a preferência e nova sessão restaura', () => {
  const storage = new Map();
  const first = loadFilesView({ storage });
  first.view._setViewMode('grid');
  assert.equal(storage.get('televault.files.viewMode'), 'grid');
  const second = loadFilesView({ storage });
  second.view.bind();
  assert.equal(second.byId('btn-view-grid').getAttribute('aria-pressed'), 'true');
  assert.equal(second.byId('btn-view-list').getAttribute('aria-pressed'), 'false');
  assert.equal(second.byId('grid-view-container').classList.contains('hidden'), false);
  assert.equal(second.byId('list-view-container').classList.contains('hidden'), true);
});

test('wizard: abre pelo +, valida etapas e confirmar cria canal derivado do caminho', async () => {
  const { view, byId, ipcCalls } = loadFilesView();
  view._lastState = { sync: { pastas: [{ chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 5 }] } };
  const loads = [];
  view.load = async (dir) => { loads.push(dir); };
  view.bind();
  view._openFolderWizard();
  const dialog = byId('folder-wizard-dialog');
  assert.equal(dialog.open, true, 'wizard abre como modal');
  assert.equal(byId('btn-wizard-confirm').disabled, true, 'confirmar desabilitado sem pasta local');
  byId('inp-wizard-local-path').value = 'D:\\Documentos\\Fiscais';
  view._refreshFolderWizard();
  assert.equal(byId('btn-wizard-confirm').disabled, false, 'confirmar habilita com local válido e canal novo derivado');
  await view._confirmFolderWizard();
  assert.deepEqual(ipcCalls, [['criarCanalPasta', 'Fiscais']]);
  assert.deepEqual(loads, ['/Fiscais']);
  assert.equal(dialog.open, false, 'wizard fecha após confirmar');
});

test('wizard: canal existente com itens mostra aviso de conflito', () => {
  const { view, byId } = loadFilesView();
  view._lastState = { sync: { pastas: [{ chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 5 }] } };
  view.load = async () => {};
  view.bind();
  view._openFolderWizard();
  byId('wizard-channel-new-radio').checked = false;
  byId('wizard-channel-existing-radio').checked = true;
  byId('inp-wizard-local-path').value = 'D:\\Documentos\\Fiscais';
  byId('sel-wizard-channel-existing').value = '/Docs';
  view._refreshFolderWizard();
  const conflict = byId('wizard-channel-conflict');
  assert.match(conflict.textContent, /5 itens/);
  assert.equal(conflict.classList.contains('hidden'), false);
  assert.equal(byId('btn-wizard-confirm').disabled, false);
});

test('wizard: os quatro radios de canal e modo atualizam a prévia ao mudar', () => {
  const { view, byId } = loadFilesView();
  view.load = async () => {};
  view.bind();
  let refreshes = 0;
  view._refreshFolderWizard = () => { refreshes++; };
  for (const id of ['wizard-channel-new-radio', 'wizard-channel-existing-radio', 'wizard-mode-placeholders-radio', 'wizard-mode-materialize-radio']) {
    const listeners = byId(id).listeners.get('change') || [];
    assert.equal(listeners.length, 1, `listener change registrado para ${id}`);
    listeners[0]();
  }
  assert.equal(refreshes, 4, 'cada escolha recalcula a prévia do assistente');
});

test('wizard: arquivos escolhidos entram na fila do canal criado', async () => {
  const { view, byId } = loadFilesView();
  view._lastState = { sync: { pastas: [] } };
  const loads = [];
  view.load = async (dir) => { loads.push(dir); };
  let openedUpload = false;
  view._openUploadModal = () => { openedUpload = true; };
  view.bind();
  view._openFolderWizard();
  byId('inp-wizard-local-path').value = 'D:\\Documentos\\Fiscais';
  view._wizardPickedFiles = [
    { name: 'nota.pdf', size: 42, webkitRelativePath: 'Fiscais/nota.pdf', path: 'D:\\Documentos\\Fiscais\\nota.pdf' },
  ];
  view._refreshFolderWizard();
  view._renderUploadQueue = () => {};
  await view._confirmFolderWizard();
  assert.deepEqual(loads, ['/Fiscais']);
  assert.equal(view._pendingUploads.length, 1);
  assert.equal(view._pendingUploads[0].isFolder, true);
  assert.deepEqual(view._pendingUploads[0].files.map((file) => file.relativePath), ['nota.pdf']);
  assert.equal(openedUpload, true, 'modal de envio abre com a fila do canal');
});
test('W1: botão + do painel anuncia Adicionar pasta sincronizada (abre o wizard)', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  const match = html.match(/id="btn-create-folder"[^>]*>/);
  assert.ok(match, 'botão + presente');
  assert.match(match[0], /title="Adicionar pasta sincronizada"/);
  assert.match(match[0], /aria-label="Adicionar pasta sincronizada"/);
  assert.doesNotMatch(html, /Nova pasta na pasta atual/);
});

test('W10: .folder-wizard-option usa a régua F1b (12px/16px peso 500 --texto)', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'style.css'), 'utf8');
  const match = css.match(/\.folder-wizard-option \{([^}]*)\}/);
  assert.ok(match, 'regra presente');
  const rule = match[1];
  assert.match(rule, /font-size:\s*var\(--fs-body-sm\)/);
  assert.match(rule, /line-height:\s*var\(--lh-body-sm\)/);
  assert.match(rule, /font-weight:\s*500/);
  assert.match(rule, /color:\s*var\(--texto\)/);
  assert.doesNotMatch(rule, /--fs-label-sm|--suave/);
});

