'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeEl {
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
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
    this.isConnected = true;
    const classes = new Set();
    this._classes = classes;
    let classNameValue = '';
    Object.defineProperty(this, 'className', {
      get() { return classNameValue; },
      set(v) { classNameValue = String(v); classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((t) => classes.add(t)); },
    });
    this.classList = {
      add: (...tokens) => tokens.forEach((token) => { classes.add(token); classNameValue = [...classes].join(' '); }),
      remove: (...tokens) => tokens.forEach((token) => { classes.delete(token); classNameValue = [...classes].join(' '); }),
      toggle: (token, force) => { const on = force === undefined ? !classes.has(token) : Boolean(force); if (on) classes.add(token); else classes.delete(token); classNameValue = [...classes].join(' '); return on; },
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
  close() { this.open = false; }
  click() {}
  focus() {}
  contains() { return false; }
  closest() { return null; }
  querySelector(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const tag = cls ? null : selector.toUpperCase();
    let found = null;
    const visit = (el) => {
      for (const child of el.children) {
        if (found) return;
        if (cls ? child._classes.has(cls) : child.tagName === tag) { found = child; return; }
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelectorAll() { return []; }
}

function walk(el, out = []) {
  out.push(el);
  for (const child of el.children || []) walk(child, out);
  return out;
}

function loadUi() {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeEl('div', id));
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
      createElement: (tag) => new FakeEl(tag),
      createElementNS: (_ns, tag) => new FakeEl(tag),
      createDocumentFragment: () => new FakeEl('fragment'),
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
  load('renderer/modules/transfers-tracker.js');
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/sync-renderers.js');
  load('renderer/modules/transfers-renderers.js');
  load('renderer/modules/transfers-view.js');
  load('renderer/modules/sync-view.js');
  return { context, dom, byId };
}

test('card de pasta sincronizada: botões só-ícone têm aria-label (não só title)', () => {
  const { context } = loadUi();
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal', arquivos: 3, bytes: 2048, apagado: false, off: false };
  const card = context.TeleVaultUI.buildFolderCard(folder, () => {}, () => {});
  const iconBtns = walk(card).filter((el) => el.tagName === 'BUTTON' && el._classes.has('ico-btn-sm'));
  assert.ok(iconBtns.length >= 2, `botões de ícone encontrados: ${iconBtns.length}`);
  for (const btn of iconBtns) {
    assert.ok(btn.getAttribute('aria-label'), `botão só-ícone sem aria-label (title=${btn.getAttribute('title')})`);
  }
});

test('card de pasta com erro de sync mostra Bloqueado e abre revisão no escopo da pasta', () => {
  const { context } = loadUi();
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal', arquivos: 3, bytes: 2048, apagado: false, off: false };
  const sync = { errosPorPasta: { k1: { code: 'merge-conflict-blocked', kind: 'conflict', retryable: false, message: 'Conflito de merge pendente; sincronização travada até resolver.' } } };
  let reviewed = null;
  let detailed = null;
  const card = context.TeleVaultUI.buildFolderCard(folder, () => {}, () => {}, () => {}, sync, (item) => { reviewed = item; }, (item) => { detailed = item; });
  const nodes = walk(card);
  assert.ok(nodes.some((el) => el.textContent === 'Bloqueado'), 'status da pasta deixa de parecer sincronizado');
  assert.ok(nodes.some((el) => el.textContent === 'Conflito de merge pendente; sincronização travada até resolver.'), 'mensagem segura do catálogo é exibida');
  const review = nodes.find((el) => el.tagName === 'BUTTON' && el.textContent === 'Revisar');
  assert.ok(review, 'ação Revisar presente');
  review.onclick();
  assert.equal(reviewed, folder, 'ação entrega a pasta exata ao fluxo de revisão');
  const details = nodes.find((el) => el.tagName === 'BUTTON' && el.textContent === 'Ver detalhes');
  assert.ok(details, 'ação Ver detalhes presente');
  details.onclick();
  assert.equal(detailed, folder, 'detalhes recebem a pasta afetada');
});

test('SyncView atualiza card quando errosPorPasta muda sem alteração na lista de pastas', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  view._dom = dom;
  view._ipc = { raw: { abrirUnidade() {} } };
  view._foldersSignature = '';
  view._onRecoverFolder = () => {};
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal', arquivos: 3, bytes: 2048, apagado: false, off: false };
  view._renderFolders([folder], { errosPorPasta: null });
  assert.ok(walk(byId('folderList')).some((el) => el.textContent === 'Sincronizado'));
  view._renderFolders([folder], { errosPorPasta: { k1: { code: 'merge-conflict-blocked', kind: 'conflict', retryable: false, message: 'Conflito de merge pendente; sincronização travada até resolver.' } } });
  const nodes = walk(byId('folderList'));
  assert.ok(nodes.some((el) => el.textContent === 'Bloqueado'), 'mudança no mapa de erros força novo render');
  assert.ok(nodes.some((el) => el.textContent === 'Revisar'), 'ação de revisão aparece sem mudar o objeto da pasta');
});

test('banner D1 resume pastas bloqueadas e Revisar conflitos encaminha a primeira pasta', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal', arquivos: 3, bytes: 2048, apagado: false, off: false };
  const sync = { pastas: [folder], errosPorPasta: { k1: { code: 'merge-conflict-blocked', kind: 'conflict', retryable: false, message: 'Conflito de merge pendente; sincronização travada até resolver.' } } };
  let reviewed = null;
  view._dom = dom;
  view._ipc = { raw: { abrirUnidade() {} } };
  view._store = { state: { sync } };
  view._foldersSignature = '';
  view._onRecoverFolder = (item) => { reviewed = item; };
  view._renderFolders([folder], sync);
  assert.equal(byId('syncConflictBanner').classList.contains('hidden'), false, 'banner aparece quando existe conflito');
  assert.match(byId('syncConflictBannerMessage').textContent, /1 pasta\(s\) bloqueada\(s\)/);
  view._reviewFirstConflict();
  assert.equal(reviewed, folder, 'CTA global revisa uma pasta afetada');
  view._renderFolders([folder], { pastas: [folder], errosPorPasta: null });
  assert.equal(byId('syncConflictBanner').classList.contains('hidden'), true, 'banner some quando o erro é resolvido');
});

test('banner D1 lista caminhos e estados resumidos sem expor IDs ou metadados sensíveis', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  view._dom = dom;
  view._foldersSignature = '';
  const folder = { path: '/Docs', chave: 'docs', title: 'Docs', arquivos: 1, bytes: 10, apagado: false, off: false };
  const sync = {
    pastas: [folder],
    errosPorPasta: { docs: { code: 'merge-conflict-blocked', kind: 'conflict', retryable: false, message: 'Conflito de merge pendente; sincronização travada até resolver.' } },
    mergeReview: { id: 'mr1:opaque', capturedAt: 10, stale: true },
    mergeConflicts: [{
      path: '/Docs/report.pdf',
      kind: 'file',
      type: 'modify-modify',
      local: { present: true, path: '/Docs/report.pdf', nodeType: 'file', size: 2048, mtime: 10 },
      remote: { present: true, path: '/Docs/report.pdf', nodeType: 'file', size: 4096, mtime: 11 },
    }, {
      path: '/meta/vault',
      kind: 'meta',
      type: 'modify-modify',
      local: { present: true },
      remote: { present: true },
    }],
  };

  view._renderFolders([folder], sync);

  const list = byId('syncConflictItems');
  assert.equal(list.classList.contains('hidden'), false);
  const rendered = walk(list).map((element) => element.textContent).join(' ');
  assert.match(rendered, /\/Docs\/report\.pdf/);
  assert.match(rendered, /Local: presente/);
  assert.match(rendered, /Nuvem: presente/);
  assert.match(rendered, /\/meta\/vault/);
  assert.match(rendered, /Revisão desatualizada/);
  assert.match(rendered, /Busque as alterações novamente/);
  assert.match(rendered, /Valores protegidos não são exibidos/);
  assert.doesNotMatch(rendered, /msgId|fileId|wrappedKey|ciphertext/);

  view._renderFolders([folder], { pastas: [folder], errosPorPasta: null, mergeConflicts: null });
  assert.equal(list.classList.contains('hidden'), true, 'lista é limpa quando o conflito deixa de existir');
});

test('erro genérico por pasta não é classificado como conflito nem oferece resolução D1', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal', arquivos: 3, bytes: 2048, apagado: false, off: false };
  const sync = { pastas: [folder], errosPorPasta: { k1: { code: 'io-failed', kind: 'error', retryable: true, message: 'Falha de leitura ou escrita.' } } };
  view._dom = dom;
  view._ipc = { raw: { abrirUnidade() {} } };
  view._foldersSignature = '';
  let retried = null;
  view._onRecoverFolder = (item) => { retried = item; };
  view._renderFolders([folder], sync);
  const nodes = walk(byId('folderList'));
  assert.ok(nodes.some((el) => el.textContent === 'Erro'), 'falha genérica mantém estado de erro');
  assert.equal(byId('syncConflictBanner').classList.contains('hidden'), true, 'banner D1 não aparece para falha genérica');
  assert.equal(nodes.some((el) => el.tagName === 'BUTTON' && el.textContent === 'Revisar'), false, 'resolução de conflito não é oferecida');
  const retry = nodes.find((el) => el.tagName === 'BUTTON' && el.textContent === 'Tentar de novo');
  assert.ok(retry, 'falha retryable oferece nova tentativa segura');
  retry.onclick();
  assert.equal(retried, folder, 'retentativa atua somente na pasta afetada');
  assert.ok(nodes.some((el) => el.tagName === 'BUTTON' && el.textContent === 'Ver detalhes'), 'erro oferece detalhes sanitizados');
});

test('Ver detalhes mostra somente metadados sanitizados do erro por pasta', () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  const folder = { path: '/Canal', chave: 'k1', title: 'Canal' };
  view._dom = dom;
  view._store = { state: { sync: { errosPorPasta: { k1: {
    code: 'io-failed', kind: 'error', retryable: true,
    message: 'Falha de leitura ou escrita.', at: 1766200000000, count: 3,
  } } } } };
  view._showSyncErrorDetails(folder);
  assert.equal(byId('sync-error-details-dialog').open, true);
  assert.equal(byId('sync-error-details-path').textContent, '/Canal');
  assert.equal(byId('sync-error-details-kind').textContent, 'Falha de sincronização');
  assert.equal(byId('sync-error-details-message').textContent, 'Falha de leitura ou escrita.');
  assert.equal(byId('sync-error-details-count').textContent, '3');
  assert.match(byId('sync-error-details-at').textContent, /2025|2026/);
  assert.equal(byId('sync-error-details-recovery').textContent, 'Uma nova tentativa segura está disponível.');
  assert.doesNotMatch(walk(byId('sync-error-details-dialog')).map((el) => el.textContent).join(' '), /io-failed/);
});

test('Sincronizar agora é bloqueado por conflito e o handler não envia IPC', async () => {
  const { context, dom, byId } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  const sync = {
    rodando: false, progresso: null, ultimo: null, marcadas: 1, auto: false, pausado: false,
    pastas: [], faltantesSync: null,
    errosPorPasta: { k1: { code: 'merge-conflict-blocked', kind: 'conflict', retryable: false, message: 'Conflito de merge pendente; sincronização travada até resolver.' } },
  };
  const calls = [];
  const toasts = [];
  const button = byId('btnSyncNow');
  const label = new FakeEl('span');
  button.appendChild(label);
  view._dom = dom;
  view._store = { state: { sync } };
  view._chats = null;
  view._ipc = { call: async (...args) => { calls.push(args); return true; } };
  view._toast = { show: (...args) => toasts.push(args) };
  view._renderSyncStatus(sync);
  assert.equal(button.disabled, true, 'botão desabilitado por conflito, mesmo sem job ativo');
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.match(button.title, /bloqueada por conflito/);
  assert.match(label.textContent, /bloqueado/);
  await view._syncNow();
  assert.equal(calls.length, 0, 'handler impede IPC mesmo se chamado programaticamente');
  assert.match(toasts[0][0], /bloqueada por conflito/);

  const clearSync = { ...sync, errosPorPasta: null };
  view._store.state = { sync: clearSync };
  view._renderSyncStatus(clearSync);
  assert.equal(button.disabled, false, 'botão volta a habilitar quando o conflito desaparece');
  assert.equal(label.textContent, 'Sincronizar agora');
  await view._syncNow();
  assert.equal(calls.length, 1, 'fluxo normal permanece disponível sem conflito');
  assert.equal(calls[0][1], 'sincronizar');
});

test('linha de conversa: texto de estado acompanha o toggle do checkbox', () => {
  const { context, dom } = loadUi();
  const view = Object.create(context.TeleVaultUI.SyncView.prototype);
  view._dom = dom;
  view._toast = { show() {} };
  const chat = { key: '1', title: 'Canal X', kind: 'grupo', ref: '1', on: true };
  view._chats = [chat];
  const row = context.TeleVaultUI.buildChatRow(chat, (c, rowLabel, checked) => view._toggleChat(c, rowLabel, checked), context.TeleVaultUI.SyncView.initials);
  const statusEl = walk(row).find((el) => el._classes.has('chat-right-lbl'));
  const chk = walk(row).find((el) => el.tagName === 'INPUT');
  assert.ok(statusEl && chk, 'linha com checkbox e rótulo de estado');
  assert.equal(statusEl.textContent, 'Ativo');

  chk.checked = false;
  chk.onchange({ target: chk });
  assert.equal(statusEl.textContent, 'Pausado', 'rótulo reflete desmarcado sem re-render');

  chk.checked = true;
  chk.onchange({ target: chk });
  assert.equal(statusEl.textContent, 'Ativo', 'rótulo reflete marcado de volta');

  const saved = { key: '2', title: 'Mensagens salvas', kind: 'salvas', ref: '2', on: true };
  view._chats = [saved];
  const savedRow = context.TeleVaultUI.buildChatRow(saved, (c, rowLabel, checked) => view._toggleChat(c, rowLabel, checked), context.TeleVaultUI.SyncView.initials);
  const savedStatus = walk(savedRow).find((el) => el._classes.has('chat-right-lbl'));
  const savedChk = walk(savedRow).find((el) => el.tagName === 'INPUT');
  savedChk.checked = false;
  savedChk.onchange({ target: savedChk });
  assert.equal(savedStatus.textContent, 'E2EE', 'conversa salva mantém rótulo E2EE');
});

test('accordion de partes: aria-label diz Recolher expandido e inverte no toggle', () => {
  const { context } = loadUi();
  const item = {
    id: 't1', name: 'video.mp4', type: 'upload', status: 'active',
    total: 1048576, done: 524288, speedBps: 0,
    partsState: [{ partIndex: 0, totalParts: 1, plainSize: 1048576, doneBytes: 524288, status: 'uploading' }],
  };
  const cb = {
    driveLetter: 'T', partSizeMib: 20, isExpanded: () => true,
    onOpenTarget() {}, onTogglePause() {}, onCancel() {}, onToggleAccordion() {}, onRetryPart() {},
  };
  const row = context.TeleVaultUI.buildActiveTransferRow(item, cb);
  const accBtn = walk(row).find((el) => el.tagName === 'BUTTON' && el._classes.has('transfer-accordion-btn'));
  assert.ok(accBtn, 'botão accordion presente');
  assert.equal(accBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(accBtn.getAttribute('aria-label'), 'Recolher partes do arquivo');

  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  view._expandedIds = new Set(['k']);
  view._toggleAccordion('k', accBtn);
  assert.equal(accBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(accBtn.getAttribute('aria-label'), 'Expandir partes do arquivo');
});

test('foco visível: checkbox/radio do diálogo e do wizard têm :focus-visible com outline do token', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer/style.css'), 'utf8');
  const dialogRule = css.match(/#drive-sync-dialog[^{]*input:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(dialogRule, 'regra #drive-sync-dialog input:focus-visible existe');
  assert.match(dialogRule[1], /outline:\s*2px solid var\(--ciano-container\)/);
  const wizardRule = css.match(/\.folder-wizard-option[^{]*input:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(wizardRule, 'regra .folder-wizard-option input:focus-visible existe');
  assert.match(wizardRule[1], /outline:\s*2px solid var\(--ciano-container\)/);
});
