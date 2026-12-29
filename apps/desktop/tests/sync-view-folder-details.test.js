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
    this.textContent = '';
    this.children = [];
    this.open = false;
    this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function loadSyncView() {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement(id));
    return elements.get(id);
  };
  const dom = { byId, setText(id, value) { byId(id).textContent = String(value); } };
  const context = {
    console,
    document: { createElement: () => new FakeElement(), createElementNS: () => new FakeElement(), addEventListener() {} },
  };
  context.TeleVaultUI = { Formatters: { bytes: (value) => `${value} bytes`, shortDate: () => '' } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/modules/sync-view.js'), 'utf8'), context, { filename: 'sync-view.js' });
  const view = new context.TeleVaultUI.SyncView({
    dom,
    ipc: { call: async () => null, raw: {} },
    toast: { show() {} },
    store: { state: null },
  });
  return { view, byId };
}

test('detalhes do canal exibem metadados seguros e abrem o diálogo', () => {
  const { view, byId } = loadSyncView();
  view._showFolderDetails({
    chave: 'channel-42', channelId: 'fallback-channel', path: '/Documentos',
    title: 'Documentos', arquivos: 7, bytes: 1536, off: false, apagado: false,
  });
  assert.equal(byId('sync-channel-details-title').textContent, 'Documentos');
  assert.equal(byId('sync-channel-details-path').textContent, '/Documentos');
  assert.equal(byId('sync-channel-details-id').textContent, 'channel-42');
  assert.equal(byId('sync-channel-details-files').textContent, '7');
  assert.equal(byId('sync-channel-details-size').textContent, '1536 bytes');
  assert.equal(byId('sync-channel-details-status').textContent, 'Sincronizado');
  assert.equal(byId('sync-channel-details-dialog').open, true);
});

test('detalhes do canal identificam estados pausado e apagado', () => {
  const { view, byId } = loadSyncView();
  view._showFolderDetails({ chave: 'paused', path: '/Pausada', off: true, apagado: false });
  assert.equal(byId('sync-channel-details-status').textContent, 'Fora da unidade');
  view._showFolderDetails({ chave: 'deleted', path: '/Removida', off: true, apagado: true });
  assert.equal(byId('sync-channel-details-status').textContent, 'Canal apagado');
  assert.equal(byId('sync-channel-details-files').textContent, '0');
  assert.equal(byId('sync-channel-details-size').textContent, '0 bytes');
});
