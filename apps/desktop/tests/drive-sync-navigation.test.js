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

test('overlay de sync: erro e pendente visíveis; demais estados sem overlay e nunca verde', () => {
  const ui = loadHelpers();
  assert.equal(typeof ui.resolveFileSyncOverlay, 'function');
  for (const state of ['error', 'conflict']) {
    const overlay = ui.resolveFileSyncOverlay(state);
    assert.equal(overlay.kind, 'error');
    assert.equal(overlay.label, 'Erro de sync');
    assert.equal(overlay.pillClass, 'badge-err-sm');
  }
  assert.equal(ui.resolveFileSyncOverlay('syncing').kind, 'pending');
  assert.equal(ui.resolveFileSyncOverlay('syncing').label, 'Pendente de sync');
  assert.equal(ui.resolveFileSyncOverlay('pending').kind, 'pending');
  for (const state of ['pinned', 'hydrated', 'online-only', 'ignored', undefined, 'unknown-xyz']) {
    assert.equal(ui.resolveFileSyncOverlay(state), null, `sem overlay para ${String(state)}`);
  }
});

test('dot da árvore: erro vermelho, pendente âmbar, demais sem dot', () => {
  const ui = loadHelpers();
  assert.equal(ui.resolveSyncTreeDotClass('error'), 'dot-err-sm');
  assert.equal(ui.resolveSyncTreeDotClass('conflict'), 'dot-err-sm');
  assert.equal(ui.resolveSyncTreeDotClass('syncing'), 'dot-amber-sm');
  assert.equal(ui.resolveSyncTreeDotClass('pending'), 'dot-amber-sm');
  assert.equal(ui.resolveSyncTreeDotClass('pinned'), '');
  assert.equal(ui.resolveSyncTreeDotClass(undefined), '');
});

test('derivação do painel: Erro > Pausado > Pendente > Sincronizado', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  assert.equal(ui.resolveSyncedFolderState({ ...folder, apagado: true, off: true }, null).kind, 'error');
  assert.equal(ui.resolveSyncedFolderState({ ...folder, apagado: true }, null).label, 'Canal apagado');
  assert.equal(ui.resolveSyncedFolderState({ ...folder, off: true }, null).kind, 'paused');
  assert.equal(ui.resolveSyncedFolderState({ ...folder, off: true }, null).actionLabel, 'Trazer de volta');
  const faltantes = { itens: [{ conversa: 'Docs', name: 'a.pdf' }, { conversa: 'Docs', name: 'b.pdf' }, { conversa: 'Outra', name: 'c.pdf' }] };
  const pendente = ui.resolveSyncedFolderState(folder, { rodando: false, faltantesSync: faltantes, progresso: null });
  assert.equal(pendente.kind, 'pending');
  assert.match(pendente.subline, /2 itens na fila/);
  const rodando = ui.resolveSyncedFolderState(folder, { rodando: true, faltantesSync: null, progresso: { conversa: 'Docs' } });
  assert.equal(rodando.kind, 'pending');
  assert.equal(ui.resolveSyncedFolderState(folder, { rodando: true, faltantesSync: null, progresso: { conversa: 'Outra' } }).kind, 'synced');
  assert.equal(ui.resolveSyncedFolderState(folder, null).kind, 'synced');
  assert.equal(ui.resolveSyncedFolderState(folder, null).label, 'Sincronizado');
});

test('árvore de pastas propaga o estado visual da listagem para o nó', () => {
  const ui = loadHelpers();
  const pastas = [{ chave: 'k', path: '/Docs', title: 'Docs', arquivos: 2 }];
  const entries = [
    { name: 'Sub', path: '/Docs/Sub', type: 'dir', itemCount: 1, state: 'error' },
    { name: 'Ok', path: '/Docs/Ok', type: 'dir', itemCount: 0, state: 'pinned' },
  ];
  const roots = ui.buildFileFolderTree(pastas, entries);
  const docs = roots.find((node) => node.path === '/Docs');
  assert.ok(docs, 'raiz /Docs presente');
  const sub = docs.children.find((node) => node.path === '/Docs/Sub');
  assert.equal(sub.state, 'error');
  const ok = docs.children.find((node) => node.path === '/Docs/Ok');
  assert.equal(ok.state, 'pinned');
});

test('seletivo do diálogo: árvore só com elegíveis; excluir pasta remove os itens dela', () => {
  const ui = loadHelpers();
  const items = [
    { path: 'Docs/a.pdf', status: 'upload-eligible', size: 10 },
    { path: 'Docs/Sub/b.pdf', status: 'upload-eligible', size: 20 },
    { path: 'Docs/c.pdf', status: 'conflict', size: 5 },
    { path: 'Fotos/d.jpg', status: 'download-placeholder-eligible', size: 0 },
    { path: 'raiz.txt', status: 'upload-eligible', size: 1 },
  ];
  const tree = ui.buildDriveSyncSelectiveTree(items);
  const docs = tree.find((node) => node.path === 'Docs');
  assert.ok(docs, 'pasta Docs presente');
  assert.equal(JSON.stringify(ui.selectiveFolderPaths(docs).sort()), JSON.stringify(['Docs/Sub/b.pdf', 'Docs/a.pdf']));
  const all = ui.collectDriveSyncSelectivePaths(items, new Set());
  assert.equal(all.count, 4);
  assert.equal(all.bytes, 31);
  const excluded = new Set(ui.selectiveFolderPaths(docs));
  const after = ui.collectDriveSyncSelectivePaths(items, excluded);
  assert.equal(JSON.stringify(after.paths.sort()), JSON.stringify(['Fotos/d.jpg', 'raiz.txt']));
  assert.equal(after.bytes, 1);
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
    this.open = false;
    this.closeCalls = 0;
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
}

function loadFilesView() {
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
    document: {
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, innerWidth: 1200, innerHeight: 800 },
  };
  vm.runInNewContext(HELPERS_JS, context, { filename: 'files-helpers.js' });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/modules/dom.js'), 'utf8'), context, { filename: 'dom.js' });
  context.TeleVaultUI.Formatters = { bytes: (value) => `${value} B`, shortDate: () => '' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/modules/files-renderers.js'), 'utf8'), context, { filename: 'files-renderers.js' });
  vm.runInNewContext(FILES_VIEW_JS, context, { filename: 'files-view.js' });
  const view = new context.TeleVaultUI.FilesView({
    dom,
    ipc: { call: async () => null, raw: {} },
    toast: { show() {} },
  });
  return { view, byId };
}

function runningJob(state) {
  return {
    state,
    direction: 'local-to-cloud',
    scope: { kind: 'all' },
    totalItems: 2,
    finishedItems: 1,
    bytesDone: 0,
    bytesTotal: 0,
    currentPath: 'a.pdf',
    items: [{ path: 'a.pdf', state: 'done', reason: '' }],
  };
}

test('diálogo: fechar travado durante o job com feedback, liberado ao concluir', () => {
  const { view, byId } = loadFilesView();
  const dialog = byId('drive-sync-dialog');
  dialog.open = true;
  view._driveSyncJobActive = true;
  view._closeDriveSyncDialog();
  assert.equal(dialog.closeCalls, 0, 'clique em fechar não fecha durante o job');
  assert.match(byId('drive-sync-job-status').textContent, /Cancelar/, 'feedback visível no status do job');

  view._renderDriveSyncJob(runningJob('running'));
  const closeBtn = byId('btn-close-drive-sync');
  assert.equal(closeBtn.disabled, true, 'fechar desabilitado durante o job');
  assert.equal(closeBtn.getAttribute('aria-disabled'), 'true');
  assert.match(closeBtn.title || '', /andamento|Cancelar/);

  view._renderDriveSyncJob(runningJob('completed'));
  assert.equal(closeBtn.disabled, false, 'fechar liberado ao concluir');
  assert.notEqual(closeBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(closeBtn.title, 'Fechar');
});

test('diálogo: Esc durante o job é bloqueado com feedback no status', () => {
  const { view, byId } = loadFilesView();
  view.bind();
  const dialog = byId('drive-sync-dialog');
  const handlers = dialog.listeners.get('cancel') || [];
  assert.ok(handlers.length > 0, 'listener de cancel registrado');
  view._driveSyncJobActive = true;
  let prevented = false;
  for (const handler of handlers) handler({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Esc não fecha o diálogo durante o job');
  assert.match(byId('drive-sync-job-status').textContent, /Cancelar/, 'feedback do Esc no status do job');
});

test('agregador CfApi expõe estado visual por arquivo', () => {
  const { FolderStatusAggregator } = require('../src/cfapi/folder-status.js');
  const aggregator = new FolderStatusAggregator({ setInSyncState: async () => {}, notifyShellItem: () => {} });
  aggregator.setFileState('Docs/erro.pdf', 'error');
  aggregator.setFileState('/Docs/fila.pdf', 'pending');
  assert.equal(typeof aggregator.getFileState, 'function');
  assert.equal(aggregator.getFileState('Docs/erro.pdf'), 'error');
  assert.equal(aggregator.getFileState('/Docs/fila.pdf'), 'pending');
  assert.equal(aggregator.getFileState('Docs/desconhecido.pdf'), undefined);
  aggregator.dispose();
});
test('diálogo: árvore seletiva travada durante o job e liberada ao concluir', () => {
  const { view } = loadFilesView();
  const folderInput = { disabled: false, dataset: { selectiveFolder: 'Docs' } };
  const pathInput = { disabled: false, dataset: { selectivePath: 'Docs/a.pdf' } };
  view._dom.queryAll = (selector) => {
    if (selector.includes('data-selective-folder')) return [folderInput];
    if (selector.includes('data-selective-path')) return [pathInput];
    return [];
  };
  view._renderDriveSyncJob(runningJob('running'));
  assert.equal(folderInput.disabled, true, 'checkbox de pasta do seletivo desabilitado durante o job');
  assert.equal(pathInput.disabled, true, 'checkbox de item do seletivo desabilitado durante o job');
  view._renderDriveSyncJob(runningJob('completed'));
  assert.equal(folderInput.disabled, false, 'checkbox de pasta liberado ao concluir');
  assert.equal(pathInput.disabled, false, 'checkbox de item liberado ao concluir');
});

function collectText(el) {
  if (!el || typeof el !== 'object') return '';
  const own = typeof el.textContent === 'string' ? el.textContent : '';
  const childText = Array.isArray(el.children) ? el.children.map(collectText).join(' ') : '';
  return `${own} ${childText}`;
}

function findRetryButton(el) {
  if (!el || typeof el !== 'object') return null;
  if (el.textContent === 'Tentar de novo' && el.listeners && el.listeners.has('click')) return el;
  for (const child of el.children || []) {
    const found = findRetryButton(child);
    if (found) return found;
  }
  return null;
}

test('listagem com falha mostra erro com retry nos três modos e retry refaz a chamada', async () => {
  const { view, byId } = loadFilesView();
  const calls = [];
  let attempt = 0;
  view._ipc.call = async (btn, method, dir) => {
    calls.push([method, dir]);
    attempt += 1;
    return attempt === 1 ? null : { path: dir, entries: [] };
  };
  await view.load('/Docs');
  assert.match(collectText(byId('file-table-body')), /Não foi possível listar/);
  assert.match(collectText(byId('file-grid-body')), /Não foi possível listar/);
  assert.match(collectText(byId('folder-tree')), /Não foi possível listar/);
  const retry = findRetryButton(byId('file-table-body'));
  assert.ok(retry, 'retry presente na lista');
  assert.ok(findRetryButton(byId('file-grid-body')), 'retry presente na grade');
  assert.ok(findRetryButton(byId('folder-tree')), 'retry presente na árvore');
  retry.listeners.get('click')[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, [['listarArquivos', '/Docs'], ['listarArquivos', '/Docs']]);
  assert.doesNotMatch(collectText(byId('file-table-body')), /Não foi possível listar/);
  assert.match(collectText(byId('file-table-body')), /Pasta vazia/);
});

test('listagem ok não mostra estado de erro', async () => {
  const { view, byId } = loadFilesView();
  view._ipc.call = async () => ({ path: '/Docs', entries: [] });
  await view.load('/Docs');
  assert.doesNotMatch(collectText(byId('file-table-body')), /Não foi possível listar/);
  assert.doesNotMatch(collectText(byId('file-grid-body')), /Não foi possível listar/);
  assert.doesNotMatch(collectText(byId('folder-tree')), /Não foi possível listar/);
  assert.match(collectText(byId('file-table-body')), /Pasta vazia/);
});

function findButton(el, text) {
  if (!el || typeof el !== 'object') return null;
  if (el.textContent === text && el.listeners && el.listeners.has('click')) return el;
  for (const child of el.children || []) {
    const found = findButton(child, text);
    if (found) return found;
  }
  return null;
}

function findEl(el, predicate) {
  if (!el || typeof el !== 'object') return null;
  if (predicate(el)) return el;
  for (const child of el.children || []) {
    const found = findEl(child, predicate);
    if (found) return found;
  }
  return null;
}

test('dot pausado: classe própria, nunca verde', () => {
  const ui = loadHelpers();
  assert.equal(ui.resolveSyncTreeDotClass('paused'), 'dot-paused-sm');
});

test('painel: Pausar pasta reflete Pausado no card/árvore e Trazer de volta retoma; erro vence pausado', async () => {
  const { view, byId } = loadFilesView();
  const pasta = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3, bytes: 10 };
  view._lastState = { sync: { pastas: [pasta] }, vault: { status: 'desbloqueado' } };
  view._currentDir = '/Docs';
  view._entries = [{ name: 'Sub', path: '/Docs/Sub', type: 'dir', itemCount: 0, size: 0, mtime: null }];
  const calls = [];
  view._ipc.call = async (btn, method, ...args) => {
    calls.push([method, ...args]);
    return method === 'listarArquivos' ? { path: args[0], entries: [{ name: 'Sub', path: '/Docs/Sub', type: 'dir', itemCount: 0, size: 0, mtime: null }] } : { ok: true };
  };
  view._renderFolderTree();
  const host = byId('folder-tree');
  assert.match(collectText(host), /Sincronizado/);
  const pauseBtn = findButton(host, 'Pausar pasta');
  assert.ok(pauseBtn, 'ação Pausar pasta no card sincronizado');
  pauseBtn.listeners.get('click')[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls.filter((call) => call[0] === 'pausarPasta'), [['pausarPasta', 'k1']]);

  view._lastState = { sync: { pastas: [{ ...pasta, off: true }] }, vault: { status: 'desbloqueado' } };
  view._renderFolderTree();
  assert.match(collectText(host), /Pausado/);
  assert.ok(findButton(host, 'Trazer de volta'), 'ação Trazer de volta no card pausado');
  assert.ok(
    findEl(host, (el) => typeof el.className === 'string' && el.className.includes('file-state-pill paused')),
    'pill Pausado (nunca verde)',
  );
  assert.ok(
    findEl(host, (el) => typeof el.className === 'string' && el.className.includes('dot-paused-sm')),
    'dot pausado nas subpastas da árvore',
  );
  const resumeBtn = findButton(host, 'Trazer de volta');
  resumeBtn.listeners.get('click')[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(calls.some((call) => call[0] === 'reativarPasta' && call[1] === 'k1'), 'retomada chama reativarPasta');

  view._lastState = { sync: { pastas: [{ ...pasta, off: true, apagado: true }] }, vault: { status: 'desbloqueado' } };
  view._renderFolderTree();
  assert.match(collectText(host), /Canal apagado/);
  assert.ok(findEl(host, (el) => typeof el.className === 'string' && el.className.includes('badge-err-sm')), 'erro vence pausado');
});

test('pausar/reativar com falha do IPC mostra erro visível em vez de silêncio', async () => {
  const { view } = loadFilesView();
  const toasts = [];
  view._showFileToast = (message) => { toasts.push(message); };
  view._ipc.call = async () => null;
  const pasta = { chave: 'k1', path: '/Docs', title: 'Docs' };
  await view._pauseSyncedFolder(pasta);
  await view._reactivateSyncedFolder(pasta);
  assert.equal(toasts.length, 2);
  assert.match(toasts[0], /Não foi possível pausar/);
  assert.match(toasts[1], /Não foi possível.*de volta/);
});

test('pausa global na derivação do painel: Erro > Pausado > Pendente > Sincronizado', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  const faltantes = { faltantesSync: { itens: [{ conversa: 'Docs', name: 'a.pdf' }] } };
  assert.equal(ui.resolveSyncedFolderState(folder, { pausado: true, ...faltantes }).kind, 'paused');
  assert.equal(ui.resolveSyncedFolderState({ ...folder, apagado: true }, { pausado: true }).kind, 'error');
  assert.equal(ui.resolveSyncedFolderState(folder, { pausado: false, ...faltantes }).kind, 'pending');
  assert.equal(ui.resolveSyncedFolderState(folder, { ...faltantes }).kind, 'pending');
});

test('derivação: erro do último job vence pausado e some com contagem zero', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  const comErro = ui.resolveSyncedFolderState(folder, null, 2);
  assert.equal(comErro.kind, 'error');
  assert.equal(comErro.label, 'Erro');
  assert.equal(comErro.actionLabel, 'Retentar sync');
  assert.match(comErro.subline, /2 item\(ns\) com erro/);
  const pausadaComErro = ui.resolveSyncedFolderState({ ...folder, off: true }, null, 1);
  assert.equal(pausadaComErro.kind, 'error', 'erro do job vence pausado');
  assert.equal(ui.resolveSyncedFolderState({ ...folder, off: true }, null, 0).kind, 'paused');
  assert.equal(ui.resolveSyncedFolderState(folder, null).label, 'Sincronizado');
});

function countButtons(el, text) {
  if (!el || typeof el !== 'object') return 0;
  const own = el.textContent === text && el.listeners && el.listeners.has('click') ? 1 : 0;
  return own + (el.children || []).reduce((sum, child) => sum + countButtons(child, text), 0);
}

test('painel: erro do job aparece só no card da pasta afetada, retentar abre o diálogo e sucesso limpa', async () => {
  const { view, byId } = loadFilesView();
  const docs = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3, bytes: 10 };
  const fotos = { chave: 'k2', path: '/Fotos', title: 'Fotos', arquivos: 1, bytes: 5 };
  view._lastState = { mountMode: 'cfapi', mounted: { mode: 'cfapi' }, sync: { pastas: [docs, fotos] }, vault: { status: 'desbloqueado' } };
  view._currentDir = '/Docs';
  view._entries = [];
  view._renderFolderTree();
  const host = byId('folder-tree');
  assert.equal(countButtons(host, 'Retentar sync'), 0, 'sem erro antes do job');

  const jobComConflito = {
    ...runningJob('partial'),
    scope: { kind: 'selected', paths: ['/Docs'] },
    totalItems: 2,
    finishedItems: 2,
    items: [
      { path: 'Docs/a.pdf', state: 'conflict', reason: 'changed' },
      { path: 'Docs/b.pdf', state: 'done', reason: '' },
    ],
  };
  view._renderDriveSyncJob(jobComConflito);
  assert.match(collectText(host), /item\(ns\) com erro no último sync/);
  assert.equal(countButtons(host, 'Retentar sync'), 1, 'retry só no card da pasta com erro');
  assert.match(collectText(host), /Sincronizado/, 'pasta vizinha segue sincronizada');

  const retry = findButton(host, 'Retentar sync');
  assert.ok(retry, 'ação Retentar sync presente');
  retry.listeners.get('click')[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(byId('drive-sync-dialog').open, true, 'retry abre o diálogo de sync na pasta');
  assert.equal(view._driveSyncScope.kind, 'selected', 'retry usa escopo selecionado');
  assert.equal(view._driveSyncScope.paths.length, 1, 'retry não amplia o escopo');
  assert.equal(view._driveSyncScope.paths[0], '/Docs', 'retry mantém somente a pasta que falhou');
  assert.equal(view._driveSyncPreview, null, 'retry exige nova prévia em vez de reenviar o job anterior');

  const jobLimpo = {
    ...runningJob('completed'),
    scope: { kind: 'selected', paths: ['/Docs'] },
    totalItems: 1,
    finishedItems: 1,
    items: [{ path: 'Docs/a.pdf', state: 'done', reason: '' }],
  };
  view._renderDriveSyncJob(jobLimpo);
  assert.doesNotMatch(collectText(host), /item\(ns\) com erro/);
  assert.equal(countButtons(host, 'Retentar sync'), 0, 'erro some após retomar com sucesso');
  assert.match(collectText(host), /Sincronizado/);
});
test('syncInfo.errosPorPasta: pasta com erro mostra o estado de erro com a message do catálogo verbatim', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  const message = 'Conflito de merge pendente; sincronização travada até resolver.';
  const sync = { errosPorPasta: { k1: { code: 'merge-conflict-blocked', message, at: 10, count: 3 } } };
  const resolved = ui.resolveSyncedFolderState(folder, sync);
  assert.equal(resolved.kind, 'error');
  assert.equal(resolved.label, 'Erro');
  assert.equal(resolved.subline, message, 'message do catálogo exibida verbatim');
  assert.equal(resolved.actionLabel, 'Retentar sync');

  const { view, byId } = loadFilesView();
  view._lastState = { sync: { pastas: [folder], errosPorPasta: sync.errosPorPasta }, vault: { status: 'desbloqueado' } };
  view._currentDir = '/Docs';
  view._entries = [];
  view._renderFolderTree();
  const host = byId('folder-tree');
  assert.match(collectText(host), /Conflito de merge pendente; sincronização travada até resolver\./);
  assert.doesNotMatch(collectText(host), /merge-conflict-blocked/, 'code nunca vira texto na UI');
  assert.equal(countButtons(host, 'Retentar sync'), 1);
});

test('syncInfo.errosPorPasta: ausente, nulo ou de outra pasta não mostra erro nem quebra', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  assert.equal(ui.resolveSyncedFolderState(folder, {}).kind, 'synced');
  assert.equal(ui.resolveSyncedFolderState(folder, { errosPorPasta: null }).kind, 'synced');
  assert.equal(ui.resolveSyncedFolderState(folder, { errosPorPasta: {} }).kind, 'synced');
  assert.equal(ui.resolveSyncedFolderState(folder, { errosPorPasta: { k2: { code: 'io-failed', message: 'Falha de leitura ou escrita.', at: 1, count: 1 } } }).kind, 'synced');

  const { view, byId } = loadFilesView();
  view._lastState = { sync: { pastas: [folder] }, vault: { status: 'desbloqueado' } };
  view._currentDir = '/Docs';
  view._entries = [];
  view._renderFolderTree();
  assert.doesNotMatch(collectText(byId('folder-tree')), /Falha ao sincronizar|item\(ns\) com erro/);
  assert.match(collectText(byId('folder-tree')), /Sincronizado/);
});

test('syncInfo.errosPorPasta: erro vence pausado, some ao sair do snapshot e entry sem message não deriva texto do code', () => {
  const ui = loadHelpers();
  const folder = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3 };
  const comErro = { errosPorPasta: { k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 2 } } };
  assert.equal(ui.resolveSyncedFolderState({ ...folder, off: true }, comErro).kind, 'error', 'erro do syncInfo vence pausado');
  const semMessage = ui.resolveSyncedFolderState(folder, { errosPorPasta: { k1: { code: 'io-failed', at: 1, count: 1 } } });
  assert.equal(semMessage.kind, 'error');
  assert.doesNotMatch(semMessage.subline, /io-failed/, 'sem message, nenhum texto é derivado do code');

  const { view, byId } = loadFilesView();
  view._currentDir = '/Docs';
  view._entries = [];
  view._lastState = { sync: { pastas: [folder], errosPorPasta: comErro.errosPorPasta }, vault: { status: 'desbloqueado' } };
  view._renderFolderTree();
  assert.match(collectText(byId('folder-tree')), /Falha ao sincronizar a pasta\./);
  view._lastState = { sync: { pastas: [folder] }, vault: { status: 'desbloqueado' } };
  view._renderFolderTree();
  assert.doesNotMatch(collectText(byId('folder-tree')), /Falha ao sincronizar a pasta\./, 'limpeza quando sai do snapshot');
  assert.match(collectText(byId('folder-tree')), /Sincronizado/);
});
