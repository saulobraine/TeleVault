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
    this.disabled = false;
    this.textContent = '';
    this.attrs = new Map();
    this.classList = { toggle() {}, add() {}, remove() {} };
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this.attrs.set(name, value); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }
  addEventListener() {}
}

function collectText(el) {
  if (!el || typeof el !== 'object') return '';
  return `${el.textContent || ''} ${(el.children || []).map(collectText).join(' ')}`;
}

function collectElements(el, predicate, result = []) {
  if (!el || typeof el !== 'object') return result;
  if (predicate(el)) result.push(el);
  for (const child of el.children || []) collectElements(child, predicate, result);
  return result;
}

function createFilesView() {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeEl(id));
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
    console, Map, Set, setTimeout, clearTimeout,
    document: {
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, innerWidth: 1200, innerHeight: 800 },
  };
  for (const file of ['renderer/modules/files-helpers.js', 'renderer/modules/dom.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
  context.TeleVaultUI.Formatters = { bytes: (value) => `${value} B`, shortDate: () => '' };
  for (const file of ['renderer/modules/files-renderers.js', 'renderer/modules/files-view.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
  const view = new context.TeleVaultUI.FilesView({
    dom, ipc: { call: async () => null, raw: {} }, toast: { show() {} },
  });
  return { view, byId };
}

test('FilesView exposes a safe public entry point for reviewing a selected sync folder', () => {
  const { view } = createFilesView();
  let openedScope = null;
  let previewCalls = 0;
  view._openDriveSyncDialog = (scope) => { openedScope = scope; };
  view._previewDriveSync = async () => { previewCalls++; };
  view.openDriveSyncForPaths(['/Docs', '  ', '/Fotos']);
  assert.equal(JSON.stringify(openedScope), JSON.stringify({ kind: 'selected', paths: ['/Docs', '/Fotos'] }));
  assert.equal(previewCalls, 1, 'review opens a fresh preview instead of replaying an old plan');
});

test('D1 conflict blocks the full scope and preserves all preview items without starting', async () => {
  const { view, byId } = createFilesView();
  const preview = {
    status: 'ready', planId: 'plan-1', planRevision: 1, expiresAt: Date.now() + 60000,
    direction: 'local-to-cloud', eligibleItems: 1, eligibleBytes: 10, blockedByConflicts: true,
    plan: { items: [
      { path: 'Docs/pronto.pdf', status: 'upload-eligible', size: 10, reason: '' },
      { path: 'Docs/conflito.pdf', status: 'conflict', size: 20, reason: 'changed' },
    ] },
  };
  view._renderDriveSyncPreview(preview);
  assert.match(collectText(byId('drive-sync-preview-counts')), /Conflitos/);
  assert.match(collectText(byId('drive-sync-preview-items')), /pronto\.pdf/);
  assert.match(collectText(byId('drive-sync-preview-items')), /conflito\.pdf/);
  const selectiveInputs = collectElements(byId('drive-sync-preview-items'), (element) => element.type === 'checkbox');
  assert.ok(selectiveInputs.length > 0, 'eligible items remain visible in the preview');
  assert.ok(selectiveInputs.every((input) => input.disabled), 'selective controls cannot bypass a scope conflict');
  assert.equal(byId('btn-start-drive-sync').disabled, true, 'any conflict blocks publication of otherwise eligible items');
  assert.match(byId('btn-start-drive-sync').textContent, /Publicação bloqueada/);
  assert.match(byId('drive-sync-preview-message').textContent, /Nenhum item deste escopo será aplicado/);

  const onlyConflict = {
    ...preview, eligibleItems: 0,
    plan: { items: [{ path: 'Docs/conflito.pdf', status: 'conflict', size: 20, reason: 'changed' }] },
  };
  view._renderDriveSyncPreview(onlyConflict);
  assert.equal(byId('btn-start-drive-sync').disabled, true, 'conflict-only scope stays blocked');
  assert.match(byId('drive-sync-preview-message').textContent, /Publicação travada/);

  let startCalls = 0;
  view._driveSyncPreview = preview;
  view._ipc.raw.startDriveSyncJob = async () => { startCalls++; return { ok: true, data: { status: 'started', jobId: 'unsafe' } }; };
  await view._startDriveSyncJob();
  assert.equal(startCalls, 0, 'renderer does not call IPC when the preview is blocked');
});
