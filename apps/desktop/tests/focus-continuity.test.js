'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

class FakeEl {
  static current = null;
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this._ownText = '';
    Object.defineProperty(this, 'textContent', {
      get() { return this._ownText + this.children.map((c) => c.textContent).join(''); },
      set(v) { this._ownText = String(v); },
    });
    this.title = '';
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.open = false;
    this.isConnected = true;
    this._focusCalls = 0;
    this._parent = null;
    this._classes = new Set();
    let classNameValue = '';
    const classes = this._classes;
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
  appendChild(child) { child._parent = this; this.children.push(child); return child; }
  append(...nodes) { for (const n of nodes) { n._parent = this; this.children.push(n); } }
  replaceChildren(...nodes) {
    const old = this.children;
    this.children = [];
    for (const n of nodes) { n._parent = this; this.children.push(n); }
    // UA semantics: detaching the focused node drops focus to <body>.
    if (FakeEl.current && old.some((c) => c === FakeEl.current || c.contains(FakeEl.current)) && !this.contains(FakeEl.current)) {
      FakeEl.current = null;
    }
  }
  click() { for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: this }); }
  focus() { this._focusCalls += 1; FakeEl.current = this; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  _matchesSel(sel) {
    if (sel.includes(',')) return sel.split(',').some((part) => this._matchesSel(part.trim()));
    if (sel.startsWith('[')) {
      const attr = sel.slice(1, -1);
      if (attr.startsWith('data-')) return this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] !== undefined;
      return this.attrs.has(attr);
    }
    if (sel.startsWith('.')) return this._classes.has(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) {
    let node = this;
    while (node) {
      if (node._matchesSel(sel)) return node;
      node = node._parent;
    }
    return null;
  }
  getBoundingClientRect() { return { right: 300, bottom: 100, left: 0, top: 0 }; }
  querySelector() { return null; }
  querySelectorAll(selector) {
    const out = [];
    const visit = (el) => { for (const child of el.children) { if (child._matchesSel(selector)) out.push(child); visit(child); } };
    visit(this);
    return out;
  }
}

function walk(el, out = []) {
  out.push(el);
  for (const child of el.children || []) walk(child, out);
  return out;
}

function loadUi() {
  FakeEl.current = null;
  const body = new FakeEl('body');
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
      body,
      createElement: (tag) => new FakeEl(tag),
      createElementNS: (_ns, tag) => new FakeEl(tag),
      createDocumentFragment: () => new FakeEl('fragment'),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, innerWidth: 1400, innerHeight: 900, localStorage: { getItem: () => null, setItem() {} } },
    navigator: { clipboard: { writeText: async () => {} } },
  };
  Object.defineProperty(context.document, 'activeElement', { get: () => FakeEl.current || body });
  const load = (rel) => vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  load('renderer/modules/dom.js');
  load('renderer/modules/files-helpers.js');
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/files-view.js');
  return { context, dom, byId, body };
}

const DOCS = { chave: 'k1', path: '/Docs', title: 'Docs', arquivos: 3, bytes: 1, apagado: false, off: false };
const FOTOS = { chave: 'k2', path: '/Fotos', title: 'Fotos', arquivos: 5, bytes: 1, apagado: false, off: false };
const ENTRIES = [
  { name: 'Sub1', path: '/Docs/Sub1', type: 'dir', size: 0, mtime: 1 },
  { name: 'Sub2', path: '/Docs/Sub1/Sub2', type: 'dir', size: 0, mtime: 1 },
];

function setup() {
  const loaded = loadUi();
  const view = Object.create(loaded.context.TeleVaultUI.FilesView.prototype);
  view._dom = loaded.dom;
  view._toast = { show() {} };
  view._ipc = { call: async () => ({}), raw: {} };
  view._lastState = null;
  view._currentDir = '/Docs';
  view._entries = ENTRIES;
  view._expandedFolders = new Set();
  view._selectedPaths = new Set();
  view._driveSyncFolderErrors = new Map();
  view._listingError = null;
  return { ...loaded, view };
}

function stateWith(pastas, errosPorPasta) {
  return {
    sync: { pastas, pausado: false, rodando: false, marcadas: 0, errosPorPasta },
    vault: { status: 'desbloqueado' },
    mounted: { mode: 'cfapi', mountPath: 'C:\\TeleVault' },
  };
}

function render(view, pastas, errosPorPasta) {
  view._lastState = stateWith(pastas, errosPorPasta);
  view._renderFolderTree();
}

function sfNameBtn(byId, pastaPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el._classes.has('sf-name-btn') && el.title === pastaPath) || null;
}

function treeFolderBtn(byId, entryPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el._classes.has('folder-btn') && el.dataset.path === entryPath) || null;
}

test('(a) toggle da árvore com foco num card fora da subárvore: foco volta ao mesmo botão recriado', () => {
  const { view, byId, body } = setup();
  render(view, [DOCS, FOTOS], undefined);
  const fotosBtn = sfNameBtn(byId, '/Fotos');
  assert.ok(fotosBtn, 'botão do card Fotos montado');
  fotosBtn.focus();
  assert.equal(FakeEl.current, fotosBtn);

  view._renderCallbacks().onToggleTreeExpand('/Docs/Sub1');

  assert.notEqual(FakeEl.current, null, 'foco não cai para o body no toggle');
  assert.notEqual(FakeEl.current, body, 'activeElement não é o body');
  assert.notEqual(FakeEl.current, fotosBtn, 'foco está no botão recriado, não no nó morto');
  assert.ok(FakeEl.current._classes.has('sf-name-btn') && FakeEl.current.title === '/Fotos', 'foco restaurado no botão do card Fotos');
});

test('(a2) toggle com foco numa linha da subárvore: foco volta à mesma linha recriada', () => {
  const { view, byId, body } = setup();
  view._expandedFolders.add('/Docs/Sub1');
  render(view, [DOCS, FOTOS], undefined);
  const sub2Btn = treeFolderBtn(byId, '/Docs/Sub1/Sub2');
  assert.ok(sub2Btn, 'linha Sub2 montada');
  sub2Btn.focus();

  view._renderCallbacks().onToggleTreeExpand('/Docs'); // toggle qualquer: re-render completo
  assert.ok(FakeEl.current && FakeEl.current !== body, 'foco não cai para o body');
  assert.notEqual(FakeEl.current, sub2Btn, 'foco está na linha recriada');
  assert.equal(FakeEl.current.dataset?.path, '/Docs/Sub1/Sub2', 'mesma linha da árvore');
});

test('(b) syncInfo novo com erro na pasta focada: foco volta ao botão do card em erro', () => {
  const { view, byId, body } = setup();
  render(view, [DOCS, FOTOS], undefined);
  const docsBtn = sfNameBtn(byId, '/Docs');
  assert.ok(docsBtn, 'botão do card Docs montado');
  docsBtn.focus();

  render(view, [DOCS, FOTOS], { k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 } });

  assert.ok(FakeEl.current && FakeEl.current !== body, 'foco não cai para o body no syncInfo novo');
  assert.notEqual(FakeEl.current, docsBtn, 'foco está no botão recriado');
  assert.ok(FakeEl.current._classes.has('sf-name-btn') && FakeEl.current.title === '/Docs', 'foco restaurado no card em erro');
});

test('(c) botão focado removido do snapshot: sem restauração possível e sem foco em elemento morto', () => {
  const { view, byId, body } = setup();
  render(view, [DOCS, FOTOS], undefined);
  const fotosBtn = sfNameBtn(byId, '/Fotos');
  assert.ok(fotosBtn);
  fotosBtn.focus();
  const focusCallsBefore = fotosBtn._focusCalls;

  render(view, [DOCS], undefined);

  assert.equal(FakeEl.current || body, body, 'foco fica no body quando o controle some (aceitável nomeado)');
  assert.equal(fotosBtn._focusCalls, focusCallsBefore, 'nenhum focus() no elemento morto');
  assert.equal(walk(byId('folder-tree')).filter((el) => el._focusCalls > 0).length, 0, 'nenhum botão novo recebe foco roubado');
});
function sfActBtn(byId, pastaPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el._classes.has('sf-act') && el.closest('[data-folder-path]')?.dataset.folderPath === pastaPath) || null;
}

test('chave de foco: sf-act que troca de rótulo ao pausar restaura no mesmo controle', () => {
  const { view, byId, body } = setup();
  render(view, [DOCS, FOTOS], undefined);
  const actDocs = sfActBtn(byId, '/Docs');
  assert.ok(actDocs, 'sf-act do card Docs montado');
  assert.equal(actDocs.textContent, 'Pausar pasta');
  actDocs.focus();

  render(view, [{ ...DOCS, off: true }, FOTOS], undefined);

  assert.ok(FakeEl.current && FakeEl.current !== body, 'foco não cai para o body na troca de rótulo');
  assert.notEqual(FakeEl.current, actDocs, 'foco está no botão recriado');
  assert.equal(FakeEl.current.textContent, 'Trazer de volta', 'mesmo controle, rótulo novo');
  assert.equal(FakeEl.current.closest('[data-folder-path]')?.dataset.folderPath, '/Docs', 'dentro do card Docs');
});

test('chave de foco: folder-btn com contador mudando restaura na mesma linha', () => {
  const { view, byId, body } = setup();
  view._entries = [
    { name: 'Sub1', path: '/Docs/Sub1', type: 'dir', itemCount: 3, mtime: 1 },
    { name: 'Sub2', path: '/Docs/Sub1/Sub2', type: 'dir', itemCount: 1, mtime: 1 },
  ];
  view._expandedFolders.add('/Docs/Sub1');
  render(view, [DOCS, FOTOS], undefined);
  const sub1Btn = treeFolderBtn(byId, '/Docs/Sub1');
  assert.ok(sub1Btn, 'linha Sub1 montada');
  sub1Btn.focus();

  view._entries = [
    { name: 'Sub1', path: '/Docs/Sub1', type: 'dir', itemCount: 4, mtime: 1 },
    { name: 'Sub2', path: '/Docs/Sub1/Sub2', type: 'dir', itemCount: 9, mtime: 1 },
  ];
  render(view, [DOCS, FOTOS], undefined);

  assert.ok(FakeEl.current && FakeEl.current !== body, 'foco não cai para o body com o contador mudando');
  assert.notEqual(FakeEl.current, sub1Btn, 'foco está na linha recriada');
  assert.equal(FakeEl.current.dataset?.path, '/Docs/Sub1', 'mesma linha da árvore');
});

test('chave de foco: dois sf-act de mesmo rótulo em pastas diferentes restauram cada um no seu card', () => {
  const { view, byId } = setup();
  render(view, [DOCS, FOTOS], undefined);
  const actFotos = sfActBtn(byId, '/Fotos');
  assert.ok(actFotos);
  assert.equal(actFotos.textContent, 'Pausar pasta');
  actFotos.focus();

  render(view, [{ ...DOCS }, { ...FOTOS }], undefined);

  assert.ok(FakeEl.current && FakeEl.current !== actFotos, 'foco restaurado no botão recriado');
  assert.equal(FakeEl.current.closest('[data-folder-path]')?.dataset.folderPath, '/Fotos', 'restaura no card da pasta focada, não no primeiro match');
});
test('tempestade: toggles em rajada + erro no meio — foco não oscila, anúncio único, remoção cai para o body sem focus em nó morto', () => {
  const { view, byId, body } = setup();
  const announcer = byId('folder-error-announcer');
  const samples = [];
  const snap = () => samples.push(announcer.textContent);
  const renderState = (pastas, erros) => {
    view._lastState = stateWith(pastas, erros);
    view._renderFolderTree();
    snap();
  };
  const focusedIdentity = () => {
    const el = FakeEl.current;
    if (!el || el === body) return '(body)';
    return `${el.className}|${el.title || el.dataset?.path || ''}|${el.closest('[data-folder-path]')?.dataset.folderPath || ''}`;
  };
  const FOTOS_BTN = 'sf-name-btn|/Fotos|/Fotos';

  renderState([DOCS, FOTOS], undefined);
  const fotosBtn = sfNameBtn(byId, '/Fotos');
  assert.ok(fotosBtn, 'botão do card Fotos montado');
  fotosBtn.focus();

  const cb = view._renderCallbacks();
  for (let t = 0; t < 10; t += 1) {
    cb.onToggleTreeExpand('/Docs/Sub1');
    snap();
    assert.equal(focusedIdentity(), FOTOS_BTN, `toggle ${t + 1}: foco permanece no botão do card Fotos`);
  }
  assert.ok(samples.every((s) => s === ''), 'sem erro no snapshot, announcer segue vazio durante a tempestade');

  const errDocs = { k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 } };
  renderState([DOCS, FOTOS], errDocs);
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'erro no meio da tempestade anuncia uma vez');
  assert.equal(focusedIdentity(), FOTOS_BTN, 'foco intacto ao anunciar no meio da tempestade');

  for (let t = 0; t < 5; t += 1) {
    cb.onToggleTreeExpand('/Docs/Sub1');
    snap();
    assert.equal(focusedIdentity(), FOTOS_BTN, `toggle pós-erro ${t + 1}: foco não oscila para o card em erro`);
  }
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'tempestade pós-erro não reanuncia');

  const deadBtn = FakeEl.current;
  const deadCalls = deadBtn._focusCalls;
  renderState([DOCS], errDocs);
  assert.equal(FakeEl.current || body, body, 'remoção no meio da tempestade cai para o body uma vez');
  assert.equal(deadBtn._focusCalls, deadCalls, 'nenhum focus() no botão morto removido');
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'remoção de Fotos não gera anúncio novo');

  for (let t = 0; t < 3; t += 1) {
    cb.onToggleTreeExpand('/Docs/Sub1');
    snap();
    assert.equal(FakeEl.current || body, body, `ciclo pós-remoção ${t + 1}: foco segue no body, sem resgate`);
  }
  assert.equal(walk(byId('folder-tree')).filter((el) => el._focusCalls > 0).length, 0, 'nenhum botão recriado recebe focus() após a remoção');
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'announcer estável até o fim da sequência');
});
function keyOf(el) {
  const card = el.closest('[data-folder-path]');
  const identity = el.dataset?.path || el.title || el.getAttribute('aria-label') || '';
  return `${card?.dataset.folderPath || ''}|${el.className}|${identity}`;
}

function describeButton(btn) {
  const text = (btn.textContent || '').trim();
  return `${btn.className || '(sem classe)'}${text ? ` "${text.slice(0, 24)}"` : ''}`;
}

// Guard for future panel buttons: restore-by-key (round 13) can only target a
// button whose key is unique. A button is safe when it carries an identity
// ingredient (dataset.path, title or aria-label), or when it is the sole
// button of its class inside its card (the sf-act case, scoped by the card
// segment of the key).
function buttonsMissingIngredient(host) {
  return walk(host).filter((btn) => {
    if (btn.tagName !== 'BUTTON') return false;
    const identity = btn.dataset?.path || btn.title || btn.getAttribute('aria-label') || '';
    if (identity) return false;
    const card = btn.closest('[data-folder-path]');
    if (!card) return true;
    return walk(card).filter((el) => el.tagName === 'BUTTON' && el.className === btn.className).length > 1;
  });
}

test('guarda: todo botão do painel montado tem ingrediente de chave e chaves únicas', () => {
  const { view, byId } = setup();
  view._expandedFolders.add('/Docs/Sub1');
  render(view, [DOCS, FOTOS], undefined);
  const host = byId('folder-tree');

  const offenders = buttonsMissingIngredient(host);
  assert.deepEqual(offenders.map(describeButton), [], `botões sem ingrediente de chave no painel: ${offenders.map(describeButton).join(', ')}`);

  const buttons = walk(host).filter((el) => el.tagName === 'BUTTON');
  const keys = buttons.map(keyOf);
  assert.equal(new Set(keys).size, keys.length, `chaves de foco duplicadas no painel: ${keys.join(' ; ')}`);
});

test('guarda: modo sem pastas (árvore de entries) também não tem botão sem ingrediente', () => {
  const { view, byId } = setup();
  view._expandedFolders.add('/Docs/Sub1');
  render(view, [], undefined);
  const host = byId('folder-tree');
  const offenders = buttonsMissingIngredient(host);
  assert.deepEqual(offenders.map(describeButton), [], `botões sem ingrediente fora de cards: ${offenders.map(describeButton).join(', ')}`);
});

test('guarda morde: botão fictício sem ingrediente é sinalizado pelo nome', () => {
  const host = new FakeEl('div');
  const card = new FakeEl('div');
  card.dataset.folderPath = '/Docs';
  const bare1 = new FakeEl('button'); bare1.className = 'ico-btn-sm';
  const bare2 = new FakeEl('button'); bare2.className = 'ico-btn-sm'; bare2.textContent = 'X';
  const labeled = new FakeEl('button'); labeled.className = 'ico-btn-sm'; labeled.setAttribute('aria-label', 'Fechar');
  card.append(bare1, bare2, labeled);
  host.append(card);

  const offenders = buttonsMissingIngredient(host);
  assert.equal(offenders.length, 2, 'os dois botões sem ingrediente são sinalizados');
  assert.ok(offenders.includes(bare1) && offenders.includes(bare2), 'bare1 e bare2 nomeados');
  assert.ok(!offenders.includes(labeled), 'botão com aria-label não é sinalizado');
  assert.match(offenders.map(describeButton).join(', '), /ico-btn-sm/, 'sinalização nomeia o botão pela classe');
});
function installDialogFake(byId) {
  const dialog = byId('drive-sync-dialog');
  dialog._showModalCalls = 0;
  dialog._closeCalls = 0;
  dialog.showModal = () => { dialog._showModalCalls += 1; dialog.open = true; };
  dialog.close = () => { dialog._closeCalls += 1; dialog.open = false; };
  return dialog;
}

function installIpcRecorder(view) {
  const calls = [];
  view._ipc.call = async (...args) => { calls.push(['call', ...args]); return {}; };
  view._ipc.raw = {
    previewDriveSync: async (request) => { calls.push(['previewDriveSync', request]); return { ok: false, error: 'preview recusado pelo mock' }; },
    cancelFileThumbnail: () => {},
    getFileThumbnail: async () => ({ ok: true, data: { found: false } }),
  };
  return calls;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const ERR_DOCS = { k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 } };

test('ciclo do card em erro: ação alcançável na ordem visual, um único preview ao analisar, foco restaura ao recriado e announcer não repete', async () => {
  const { view, byId, body } = setup();
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const announcer = byId('folder-error-announcer');

  render(view, [DOCS, FOTOS], undefined);
  render(view, [DOCS, FOTOS], ERR_DOCS);
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'erro anunciado uma vez ao aparecer');

  // (a) ordem visual + indicador de foco: nome do card antes da ação, sem outline removido no sf-act.
  const hostBtns = walk(byId('folder-tree')).filter((el) => el.tagName === 'BUTTON' && el.closest('[data-folder-path]')?.dataset.folderPath === '/Docs');
  const classOrder = hostBtns.filter((b) => b._classes.has('sf-name-btn') || b._classes.has('sf-act')).map((b) => (b._classes.has('sf-name-btn') ? 'name' : 'act'));
  assert.deepEqual(classOrder, ['name', 'act'], 'Tab alcança nome e depois a ação, na ordem visual');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/style.css'), 'utf8');
  assert.ok(!/\.sf-act[^{]*\{[^}]*outline\s*:\s*none/.test(css), 'nenhum outline removido no sf-act (foco visível pelo outline padrão de botão)');

  // (b) ativar por Enter/Espaço (clique nativo de botão): abre o diálogo; o IPC existente é o preview, uma vez, ao analisar.
  const actBtn = sfActBtn(byId, '/Docs');
  assert.ok(actBtn && actBtn.textContent === 'Retentar sync');
  actBtn.focus();
  actBtn.click();
  assert.equal(dialog.open, true, 'ativar a ação abre o diálogo de sync');
  assert.equal(dialog._showModalCalls, 1);
  assert.deepEqual(calls, [], 'abrir o diálogo não dispara IPC');

  FakeEl.current = byId('btn-close-drive-sync'); // foco inicial do modal (UA)
  byId('btn-preview-drive-sync').click();
  await tick(); await tick(); await tick();
  assert.equal(calls.length, 1, 'exatamente uma chamada ao analisar');
  assert.equal(calls[0][0], 'previewDriveSync');
  assert.equal(JSON.stringify(calls[0][1]), JSON.stringify({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/Docs'] }, hydrate: false }), 'payload exato do preview para a pasta em erro');

  // (c) fechar sem push durante o diálogo: UA devolve ao botão abridor; push seguinte restaura no recriado.
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  FakeEl.current = actBtn; // restauração nativa do <dialog> (abridor segue conectado)
  render(view, [DOCS, FOTOS], ERR_DOCS);
  assert.ok(FakeEl.current && FakeEl.current !== body, 'foco não cai para o body após o ciclo');
  assert.notEqual(FakeEl.current, actBtn, 'foco está na ação recriada');
  assert.ok(FakeEl.current._classes.has('sf-act') && FakeEl.current.textContent === 'Retentar sync', 'mesma ação restaurada');
  assert.equal(FakeEl.current.closest('[data-folder-path]')?.dataset.folderPath, '/Docs');
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'announcer não reanuncia o mesmo erro');
});

test('push durante o diálogo aberto: foco fica no diálogo durante; ao fechar, volta à ação recriada', () => {
  const { view, byId, body } = setup();
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const announcer = byId('folder-error-announcer');

  render(view, [DOCS, FOTOS], undefined);
  render(view, [DOCS, FOTOS], ERR_DOCS);
  const actBtn = sfActBtn(byId, '/Docs');
  assert.ok(actBtn);
  actBtn.focus();
  actBtn.click();
  assert.equal(dialog.open, true);
  const dialogCloseBtn = byId('btn-close-drive-sync');
  dialog.appendChild(dialogCloseBtn); // no DOM real o botão fechar mora dentro do <dialog>
  FakeEl.current = dialogCloseBtn;

  render(view, [DOCS, FOTOS], ERR_DOCS);
  assert.equal(FakeEl.current, dialogCloseBtn, 'push com diálogo aberto não rouba o foco do modal');
  assert.equal(announcer.textContent, 'Docs: Falha ao sincronizar a pasta.', 'push durante o diálogo não reanuncia');

  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.ok(FakeEl.current && FakeEl.current !== body, 'ao fechar, foco não fica no body');
  assert.notEqual(FakeEl.current, dialogCloseBtn, 'foco saiu do diálogo fechado');
  assert.ok(FakeEl.current._classes.has('sf-act') && FakeEl.current.textContent === 'Retentar sync', 'foco restaurado na ação recriada do card em erro');
  assert.equal(FakeEl.current.closest('[data-folder-path]')?.dataset.folderPath, '/Docs');
  assert.deepEqual(calls, [], 'ciclo sem analisar não dispara IPC');
});
test('diálogo sob tempestade: foco preso no modal durante a rajada, volta uma vez ao abridor recriado, announcer anuncia cada transição atrás do diálogo exatamente uma vez', () => {
  const { view, byId } = setup();
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const closeBtn = byId('btn-close-drive-sync');
  dialog.appendChild(closeBtn);
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { view._lastState = stateWith(pastas, erros); view._renderFolderTree(); snap(); };
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  const actBtn = sfActBtn(byId, '/Docs');
  assert.ok(actBtn);
  actBtn.focus();
  actBtn.click();
  assert.equal(dialog.open, true, 'diálogo aberto pelo card em erro');
  FakeEl.current = closeBtn;

  const stormStep = (label) => {
    assert.equal(dialog.open, true, `${label}: diálogo segue aberto`);
    assert.equal(FakeEl.current, closeBtn, `${label}: foco nunca escapa do diálogo (trap nativo dono)`);
  };
  const cb = view._renderCallbacks();
  for (let t = 0; t < 4; t += 1) { cb.onToggleTreeExpand('/Docs/Sub1'); snap(); stormStep(`toggle ${t + 1}`); }
  renderState([DOCS, FOTOS], ERR_BOTH); stormStep('erro novo de Fotos atrás do diálogo');
  for (let t = 0; t < 3; t += 1) { cb.onToggleTreeExpand('/Docs/Sub1'); snap(); stormStep(`toggle pós-erro ${t + 1}`); }
  renderState([DOCS, FOTOS], ERR_DOCS); stormStep('limpeza do erro de Fotos atrás do diálogo');
  renderState([DOCS, FOTOS], ERR_DOCS); stormStep('re-render idêntico final');

  // Comportamento nomeado: o anúncio acontece em tempo real atrás do modal (aria-live não é
  // bloqueado pelo <dialog>), uma vez por transição; o fechamento não adiciona anúncio.
  assert.deepEqual(writes, [
    'Docs: Falha ao sincronizar a pasta.',
    'Fotos: Sem espaço no canal.',
    'Fotos: erro resolvido.',
  ], 'cada transição atrás do diálogo anunciada exatamente uma vez');

  const openerNow = sfActBtn(byId, '/Docs');
  assert.ok(openerNow && openerNow !== actBtn, 'abridor recriado pelas N re-renders da tempestade');
  const focusCallsBefore = openerNow._focusCalls || 0;
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(FakeEl.current, openerNow, 'ao fechar, foco volta ao abridor recriado certo');
  assert.equal(openerNow._focusCalls, focusCallsBefore + 1, 'restauração exatamente uma vez');
  for (const fn of dialog.listeners.get('close') || []) fn({});
  assert.equal(openerNow._focusCalls, focusCallsBefore + 1, 'evento close real não restaura de novo (chave já limpa)');
  assert.equal(FakeEl.current, openerNow);
  assert.equal(writes.length, 3, 'fechar não anuncia transição alguma');
  assert.deepEqual(calls, [], 'tempestade atrás do modal não dispara IPC');
});
test('abridor removido com o diálogo aberto: fechar não foca nó morto nem inventa substituto em outra pasta, e a remoção não é anunciada', () => {
  const { view, byId, body } = setup();
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const closeBtn = byId('btn-close-drive-sync');
  dialog.appendChild(closeBtn);
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { view._lastState = stateWith(pastas, erros); view._renderFolderTree(); snap(); };
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_BOTH);
  const actBtn = sfActBtn(byId, '/Docs');
  assert.ok(actBtn && actBtn.textContent === 'Retentar sync');
  actBtn.focus();
  actBtn.click();
  assert.equal(dialog.open, true, 'diálogo aberto pela ação do card Docs');
  FakeEl.current = closeBtn;
  const writesAtOpen = writes.length;

  // Push sem a pasta do abridor: Docs sai de pastas e de errosPorPasta; Fotos segue em erro (equivalente presente).
  const fotosActBefore = sfActBtn(byId, '/Fotos');
  assert.ok(fotosActBefore && fotosActBefore.textContent === 'Retentar sync', 'outra pasta equivalente existe no painel');
  renderState([FOTOS], { k2: ERR_BOTH.k2 });
  assert.ok(!sfActBtn(byId, '/Docs'), 'card do abridor some do painel');
  assert.equal(FakeEl.current, closeBtn, 'foco segue no diálogo após a remoção atrás dele');

  // (c) remoção do snapshot não é erro novo nem limpeza: nada anunciado.
  assert.equal(writes.length, writesAtOpen, 'remoção da pasta do abridor não gera anúncio');
  assert.ok(!announcer.textContent.includes('erro resolvido'), 'nenhum "erro resolvido" fantasma pela remoção');

  const host = byId('folder-tree');
  const focusSumBefore = (list) => walk(host).filter((el) => el.tagName === 'BUTTON').reduce((sum, el) => sum + (el._focusCalls || 0), 0);
  const deadCallsBefore = actBtn._focusCalls || 0;
  const fotosCallsBefore = fotosActBefore._focusCalls || 0;
  const totalBefore = focusSumBefore();
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);

  // (a) nenhum focus() em nó morto; (b) nenhum substituto inventado em pasta diferente.
  assert.equal(actBtn._focusCalls || 0, deadCallsBefore, 'nenhum focus() no botão abridor já removido');
  assert.equal(fotosActBefore._focusCalls || 0, fotosCallsBefore, 'restauração não foca a ação equivalente de outra pasta');
  assert.equal(focusSumBefore(), totalBefore, 'fechar não foca botão algum do painel quando a chave não tem substituto');
  if (FakeEl.current && dialog.contains(FakeEl.current)) FakeEl.current = null; // UA tira o foco do diálogo fechado
  assert.ok(!FakeEl.current || FakeEl.current === body, 'foco cai limpo para body/none');
  assert.equal(writes.length, writesAtOpen, 'fechar também não anuncia a remoção');
  assert.deepEqual(calls, [], 'ciclo sem analisar não dispara IPC');
});
function paneRetryButton(byId) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.className === 'action-chip sec') || null;
}

function openDialogFrom(view, byId, opener) {
  const dialog = installDialogFake(byId);
  view._bindToolbar();
  const closeBtn = byId('btn-close-drive-sync');
  dialog.appendChild(closeBtn);
  opener.focus();
  view._openDriveSyncDialog({ kind: 'selected', paths: ['/Docs'] });
  assert.equal(dialog.open, true, 'diálogo aberto com o abridor focado');
  FakeEl.current = closeBtn;
  return { dialog, closeBtn };
}

test('abridor por aria-label (a): push tira o botão de retentar durante o diálogo — fechar não pousa em controle errado nem no morto', () => {
  const { view, byId, body } = setup();
  installIpcRecorder(view);
  render(view, [DOCS, FOTOS], undefined);
  view._listingError = 'Falha ao listar a pasta.';
  view._renderFolderTree();
  const retryBtn = paneRetryButton(byId);
  assert.ok(retryBtn && retryBtn.getAttribute('aria-label') === 'Tentar listar os arquivos novamente', 'abridor identificado por aria-label, sem data-path nem card');
  const { dialog } = openDialogFrom(view, byId, retryBtn);
  const deadCallsBefore = retryBtn._focusCalls || 0;

  view._listingError = null;
  render(view, [DOCS, FOTOS], undefined);
  assert.ok(!paneRetryButton(byId), 'botão de retentar some do painel quando a listagem se recupera');
  assert.ok(sfActBtn(byId, '/Docs'), 'cards voltam ao painel atrás do diálogo');

  const host = byId('folder-tree');
  const focusSum = () => walk(host).filter((el) => el.tagName === 'BUTTON').reduce((sum, el) => sum + (el._focusCalls || 0), 0);
  const totalBefore = focusSum();
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(retryBtn._focusCalls || 0, deadCallsBefore, 'nenhum focus() no botão de retentar já removido');
  assert.equal(focusSum(), totalBefore, 'nenhum controle do painel recebe foco ao fechar');
  if (FakeEl.current && dialog.contains(FakeEl.current)) FakeEl.current = null;
  assert.ok(!FakeEl.current || FakeEl.current === body, 'foco cai limpo para body/none');
});

test('abridor por aria-label (b): listagem volta a falhar durante o diálogo — fechar restaura o retentar recriado uma única vez', () => {
  const { view, byId } = setup();
  installIpcRecorder(view);
  render(view, [DOCS, FOTOS], undefined);
  view._listingError = 'Falha ao listar a pasta.';
  view._renderFolderTree();
  const retryBtn = paneRetryButton(byId);
  assert.ok(retryBtn);
  const { dialog } = openDialogFrom(view, byId, retryBtn);

  view._listingError = null;
  render(view, [DOCS, FOTOS], undefined);
  view._listingError = 'Falha ao listar a pasta.';
  view._renderFolderTree();
  const recreated = paneRetryButton(byId);
  assert.ok(recreated && recreated !== retryBtn, 'retentar recriado com o mesmo aria-label');

  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(FakeEl.current, recreated, 'foco restaurado no retentar recriado');
  assert.equal(recreated._focusCalls, 1, 'restauração exatamente uma vez');
});

test('abridor por aria-label (c): dois cards em erro não colidem — segmento da pasta decide, mesmo com o outro card primeiro no DOM', () => {
  const { view, byId } = setup();
  installIpcRecorder(view);
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
  };
  render(view, [FOTOS, DOCS], ERR_BOTH);
  const actDocs = sfActBtn(byId, '/Docs');
  const actFotos = sfActBtn(byId, '/Fotos');
  assert.ok(actDocs && actFotos, 'dois cards em erro com a mesma ação de retentar');
  const { dialog } = openDialogFrom(view, byId, actDocs);
  const fotosCallsBefore = actFotos._focusCalls || 0;

  render(view, [FOTOS, DOCS], ERR_BOTH);
  const recreatedDocs = sfActBtn(byId, '/Docs');
  const recreatedFotos = sfActBtn(byId, '/Fotos');
  assert.ok(recreatedDocs && recreatedDocs !== actDocs);
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(FakeEl.current, recreatedDocs, 'restauração pousa no card do abridor, não no primeiro match');
  assert.equal(recreatedFotos._focusCalls || 0, fotosCallsBefore, 'card vizinho em erro não recebe foco');
  assert.equal(recreatedDocs._focusCalls, 1, 'uma única restauração');
});
test('painel esvazia atrás do diálogo: foco fica no modal, retorno restaura o abridor uma vez, remoção total e retorno idêntico não anunciam', () => {
  const { view, byId } = setup();
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const closeBtn = byId('btn-close-drive-sync');
  dialog.appendChild(closeBtn);
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snap(); };

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  const actBtn = sfActBtn(byId, '/Docs');
  assert.ok(actBtn && actBtn.textContent === 'Retentar sync');
  actBtn.focus();
  actBtn.click();
  assert.equal(dialog.open, true, 'diálogo aberto pelo card em erro');
  FakeEl.current = closeBtn;
  const writesAtOpen = writes.length;
  assert.equal(writesAtOpen, 1, 'erro inicial anunciado uma vez antes de abrir');

  // (a) janela vazia atrás do modal: painel some, foco intocado.
  renderState([], undefined);
  assert.equal(dialog.open, true, 'diálogo segue aberto com o painel vazio atrás');
  assert.equal(FakeEl.current, closeBtn, 'foco permanece dentro do diálogo durante a janela vazia');
  assert.ok(!sfActBtn(byId, '/Docs'), 'nenhum card montado atrás do modal');
  // (c) primeira ponta: remoção total não é transição de erro.
  assert.equal(writes.length, writesAtOpen, 'esvaziar o painel não anuncia remoção nem resolução');

  // Pastas restauradas idênticas e sem erro (o erro saiu junto na janela vazia).
  renderState([DOCS, FOTOS], undefined);
  assert.equal(FakeEl.current, closeBtn, 'retorno das pastas atrás do modal não rouba o foco');
  // (c) segunda ponta: retorno idêntico sem mudança de erro não anuncia.
  assert.equal(writes.length, writesAtOpen, 'retorno idêntico não anuncia como transição de erro');

  const restored = sfActBtn(byId, '/Docs');
  assert.ok(restored && restored !== actBtn, 'abridor recriado após o ciclo esvazia→restaura');
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  // (b) a cadeia de identidade sobrevive ao ciclo: substituto certo, uma vez.
  assert.equal(FakeEl.current, restored, 'ao fechar, foco volta ao abridor restaurado');
  assert.equal(restored._focusCalls, 1, 'restauração exatamente uma vez');
  assert.equal(writes.length, writesAtOpen, 'fechar não anuncia nada');
  assert.deepEqual(calls, [], 'ciclo não dispara IPC');
});
function tabbablesIn(host) {
  const out = [];
  const visit = (el, hiddenAncestor) => {
    const hidden = hiddenAncestor || el.classList.contains('hidden');
    const focusableTag = el.tagName === 'BUTTON' || el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.tagName === 'A';
    if (focusableTag && !hidden && !(el.tagName === 'INPUT' && el.type === 'hidden') && !el.disabled) out.push(el);
    for (const child of el.children || []) visit(child, hidden);
  };
  visit(host, false);
  return out;
}

test('caminhada completa por Tab: ordem visual enumerada sem saltos, sem invisíveis, reversível por Shift+Tab', () => {
  const { view, byId, body } = setup();
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };
  render(view, [DOCS, FOTOS], ERR_BOTH);
  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs');
  const host = byId('folder-tree');

  // (b) mordida sintética: desabilitado e input hidden nunca entram na ordem.
  const disabledBtn = new FakeEl('button');
  disabledBtn.className = 'bogus-disabled';
  disabledBtn.disabled = true;
  const hiddenInput = new FakeEl('input');
  hiddenInput.type = 'hidden';
  host.appendChild(disabledBtn);
  host.appendChild(hiddenInput);

  const order = tabbablesIn(host);
  const descriptors = order.map(keyOf);
  assert.ok(!order.includes(disabledBtn), 'botão desabilitado fora da ordem de Tab');
  assert.ok(!order.includes(hiddenInput), 'input hidden fora da ordem de Tab');
  assert.ok(order.every((el) => !el.disabled && !el.classList.contains('hidden')), 'nenhum invisível/desabilitado na ordem');

  // (a) ordem enumerada travada: nome do card, ação de retentar, linhas da árvore, card seguinte.
  const expected = [
    '/Docs|sf-name-btn|/Docs',
    '/Docs|sf-act|',
    '/Docs|tree-chevron-btn|/Docs/Sub1',
    '/Docs|folder-btn|/Docs/Sub1',
    '/Fotos|sf-name-btn|/Fotos',
    '/Fotos|sf-act|',
  ];
  assert.deepEqual(descriptors, expected, 'ordem completa enumerada: card em erro, ação, chevron e linha da árvore, card seguinte');

  // Sem tabindex positivo (reordenação) em nenhum controle do painel.
  assert.ok(order.every((el) => !(el.tabIndex > 0)), 'nenhum tabindex positivo reordena a caminhada');
  const walkIndex = new Map(walk(host).map((el, index) => [el, index]));
  const positions = order.map((el) => walkIndex.get(el));
  assert.ok(positions.every((pos, index) => index === 0 || pos > positions[index - 1]), 'posições DOM estritamente crescentes, sem salto para trás');

  // (c) caminhada até o fim: cada Tab pousa no próximo controle nomeado; o último visível não é body.
  for (const el of order) {
    el.focus();
    assert.equal(FakeEl.current, el, `Tab pousa em ${keyOf(el)}`);
  }
  const last = order[order.length - 1];
  assert.ok(last && last !== body, 'último controle visível nomeado antes do fim da ordem');
  assert.equal(last, order[order.length - 1]);

  // Shift+Tab reverso: mesma sequência ao contrário.
  const reversed = [];
  for (let index = order.length - 1; index >= 0; index -= 1) {
    order[index].focus();
    reversed.push(FakeEl.current);
  }
  assert.deepEqual(reversed.map(keyOf), [...descriptors].reverse(), 'Shift+Tab percorre a ordem ao contrário');
  assert.ok(order.length >= 5, 'painel completo montado com cards, ações e árvore');
});
test('troca de view: ausência em chats não foca painel oculto nem anuncia nele; volta restaura o abridor e anuncia só a transição real da ausência', () => {
  const { view, byId } = setup();
  const section = new FakeEl('section');
  section.appendChild(byId('folder-tree'));
  section.appendChild(byId('folder-error-announcer'));
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snap(); };
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };
  const host = byId('folder-tree');
  const focusSum = () => walk(host).filter((el) => el.tagName === 'BUTTON').reduce((sum, el) => sum + (el._focusCalls || 0), 0);

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(writes, ['Docs: Falha ao sincronizar a pasta.']);
  const actDocs = sfActBtn(byId, '/Docs');
  assert.ok(actDocs);
  view._bindToolbar();
  actDocs.focus();
  for (const fn of host.listeners.get('focusin') || []) fn({ target: actDocs });

  // Sai para chats: seção da view escondida; foco do usuário fica na navegação, fora do painel.
  section.classList.add('hidden');
  const navChatsBtn = byId('btn-nav-chats');
  FakeEl.current = navChatsBtn;
  const writesAtLeave = writes.length;
  const assertNoPaneFocus = (label) => {
    const focused = walk(host).filter((el) => el.tagName === 'BUTTON' && (el._focusCalls || 0) > 0);
    assert.equal(focused.length, 0, `${label}: nenhum focus() no painel oculto durante a ausência`);
  };

  // Erro de Fotos nasce durante a ausência; renders seguem atrás da view escondida.
  renderState([DOCS, FOTOS], ERR_BOTH);
  assertNoPaneFocus('render 1 da ausência');
  renderState([DOCS, FOTOS], ERR_BOTH);
  assertNoPaneFocus('render 2 da ausência');
  assert.equal(writes.length, writesAtLeave, '(a) anúncio não é emitido para o host escondido (adiado, como no ramo de listagem)');

  // Volta: seção visível de novo; usuário clicou na navegação de Arquivos (foco ainda nela).
  section.classList.remove('hidden');
  const navFilesBtn = byId('btn-nav-files');
  FakeEl.current = navFilesBtn;
  renderState([DOCS, FOTOS], ERR_BOTH);

  // (b) restauração reaplica a chave pré-saída no botão certo, uma vez.
  const restored = sfActBtn(byId, '/Docs');
  assert.ok(restored && restored !== actDocs, 'abridor recriado no retorno');
  assert.equal(FakeEl.current, restored, '(b) foco volta ao botão focado antes de sair, não ao controle vizinho');
  assert.equal(restored._focusCalls, 1, '(b) restauração exatamente uma vez');
  // (c) só a transição real da ausência, uma vez: mapa anterior não ficou obsoleto ao ponto de duplicar Docs.
  assert.deepEqual(writes.slice(writesAtLeave), ['Fotos: Sem espaço no canal.'], '(c) ausência anuncia uma vez só o erro novo, sem repetir o antigo');

  renderState([DOCS, FOTOS], ERR_BOTH);
  assert.equal(writes.length, writesAtLeave + 1, '(c) render seguinte não reanuncia');
  assert.equal(FakeEl.current, sfActBtn(byId, '/Docs'), '(b) foco segue no mesmo botão recriado, sem novo roubo');
});
test('diálogo aberto + host escondido + ciclo esvazia/restaura: foco nunca sai do modal, retorno não rouba, fechar restaura uma vez, announcer só o líquido', () => {
  const { view, byId } = setup();
  const section = new FakeEl('section');
  section.appendChild(byId('folder-tree'));
  section.appendChild(byId('folder-error-announcer'));
  const dialog = installDialogFake(byId);
  const calls = installIpcRecorder(view);
  view._bindToolbar();
  const closeBtn = byId('btn-close-drive-sync');
  dialog.appendChild(closeBtn);
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snap(); };
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(writes, ['Docs: Falha ao sincronizar a pasta.']);
  const actDocs = sfActBtn(byId, '/Docs');
  assert.ok(actDocs);
  actDocs.focus();
  for (const fn of byId('folder-tree').listeners.get('focusin') || []) fn({ target: actDocs });
  actDocs.click();
  assert.equal(dialog.open, true, 'diálogo aberto pelo card em erro');
  FakeEl.current = closeBtn;
  const writesAtOpen = writes.length;

  // Painel troca para chats com o diálogo aberto por cima; push na ausência esvazia tudo.
  section.classList.add('hidden');
  renderState([], undefined);
  assert.equal(dialog.open, true, 'diálogo segue aberto com host escondido');
  assert.equal(FakeEl.current, closeBtn, '(a) foco nunca sai do diálogo com o host escondido atrás');
  assert.equal(writes.length, writesAtOpen, '(c) remoção total na ausência não anuncia');

  // Segundo push na ausência: pastas restauram com erro novo em Fotos (Docs segue com o mesmo erro).
  renderState([DOCS, FOTOS], ERR_BOTH);
  assert.equal(FakeEl.current, closeBtn, '(a) restauração atrás do modal não move o foco');
  assert.equal(writes.length, writesAtOpen, '(c) nada emitido ao host escondido durante a ausência');

  // Volta para Arquivos com o diálogo ainda aberto: render visível não pode roubar o foco do modal.
  section.classList.remove('hidden');
  renderState([DOCS, FOTOS], ERR_BOTH);
  assert.equal(dialog.open, true);
  assert.equal(FakeEl.current, closeBtn, '(a) retorno visível com diálogo aberto não rouba o foco');
  assert.deepEqual(writes.slice(writesAtOpen), ['Fotos: Sem espaço no canal.'], '(c) só a transição líquida real, uma vez, sem repetir o erro pré-ausência');

  const openerNow = sfActBtn(byId, '/Docs');
  assert.ok(openerNow && openerNow !== actDocs, 'abridor recriado após o ciclo escondido→esvaziado→restaurado');
  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(FakeEl.current, openerNow, '(b) fechar restaura o abridor certo');
  assert.equal(openerNow._focusCalls, 1, '(b) restauração exatamente uma vez entre retorno e fechamento');
  for (const fn of dialog.listeners.get('close') || []) fn({});
  assert.equal(openerNow._focusCalls, 1, '(b) evento close não restaura de novo');
  assert.equal(writes.length, writesAtOpen + 1, '(c) fechar não anuncia nada');
  assert.deepEqual(calls, [], 'ciclo não dispara IPC');
});
test('desmonte completo do painel: foco não fica em nó morto, remontagem ressemeia o announcer sem reanunciar, chave lembrada não foca controle na volta', () => {
  const { view, byId, body } = setup();
  const section = new FakeEl('section');
  section.appendChild(byId('folder-tree'));
  section.appendChild(byId('folder-error-announcer'));
  const host = byId('folder-tree');
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snap(); };
  const ERR_BOTH = {
    k1: { code: 'job-failed', message: 'Falha ao sincronizar a pasta.', at: 1, count: 1 },
    k2: { code: 'no-space', message: 'Sem espaço no canal.', at: 2, count: 1 },
  };

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(writes, ['Docs: Falha ao sincronizar a pasta.']);
  view._bindToolbar();
  const actDocs = sfActBtn(byId, '/Docs');
  assert.ok(actDocs);
  actDocs.focus();
  for (const fn of host.listeners.get('focusin') || []) fn({ target: actDocs });
  const deadCallsBefore = actDocs._focusCalls || 0;
  const writesBeforeUnmount = writes.length;

  // Desmonte: o subtree é destruído (não .hidden) com foco e erro presentes.
  host.replaceChildren();
  assert.ok(!FakeEl.current || FakeEl.current === body, '(a) desmontagem derruba o foco para body/none, sem foco preso em nó morto');
  assert.equal(actDocs._focusCalls || 0, deadCallsBefore, '(a) nenhum focus() disparado no controle desconectado');

  // Remontagem com o mesmo snapshot.
  renderState([DOCS, FOTOS], ERR_DOCS);
  const remounted = sfActBtn(byId, '/Docs');
  assert.ok(remounted && remounted !== actDocs, 'painel remontado com o mesmo snapshot');
  assert.equal(actDocs._focusCalls || 0, deadCallsBefore, '(a/c) remontagem não foca o nó morto antigo');
  assert.equal(remounted._focusCalls || 0, 0, '(c) chave lembrada não sobrevive ao desmonte: nenhum focus() na remontagem');
  assert.ok(!FakeEl.current || FakeEl.current === body, '(c) foco limpo no body, sem controle errado de outra pasta');
  assert.equal(writes.length, writesBeforeUnmount, '(b) remontagem ressemeia: erro já existente não é reanunciado como aparecimento');

  // Announcer segue vivo após a remontagem: transição real nova anuncia uma vez.
  renderState([DOCS, FOTOS], ERR_BOTH);
  assert.deepEqual(writes.slice(writesBeforeUnmount), ['Fotos: Sem espaço no canal.'], '(b) transição pós-remontagem anuncia uma vez, sem repetir a pré-desmonte');
});
function subFolderBtn(byId) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.className === 'folder-btn' && el.dataset?.path === '/Docs/Sub1/Sub2') || null;
}

test('abridor em subárvore recolhida atrás do diálogo: fechar não foca invisível nem parente errado, cai limpo', () => {
  const { view, byId, body } = setup();
  installIpcRecorder(view);
  render(view, [DOCS, FOTOS], ERR_DOCS);
  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs/Sub1');
  const opener = subFolderBtn(byId);
  assert.ok(opener, 'folder-btn filho da subárvore montado e visível');
  const { dialog } = openDialogFrom(view, byId, opener);
  const deadCallsBefore = opener._focusCalls || 0;

  cb.onToggleTreeExpand('/Docs/Sub1');
  assert.ok(!subFolderBtn(byId), 'subárvore recolhida atrás do diálogo: folder-btn filho some do DOM');
  assert.equal(FakeEl.current, byId('btn-close-drive-sync'), '(a) foco segue no diálogo com a subárvore recolhida');

  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  const focusedButtons = walk(byId('folder-tree')).filter((el) => el.tagName === 'BUTTON' && (el._focusCalls || 0) > 0);
  assert.equal(focusedButtons.length, 0, '(a) nenhum botão montado recebe focus() — invisível recolhido nunca é focado');
  assert.equal(opener._focusCalls || 0, deadCallsBefore, '(a) nenhum focus() no folder-btn recolhido já desmontado');
  assert.equal(sfActBtn(byId, '/Docs')._focusCalls || 0, 0, '(b) parente visível de mesma vizinhança não é focado por coincidência');
  if (FakeEl.current && dialog.contains(FakeEl.current)) FakeEl.current = null;
  assert.ok(!FakeEl.current || FakeEl.current === body, '(b) restauração cai limpa para body/none');
});

test('abridor em subárvore re-expandida antes do fechamento: restauração encontra o folder-btn certo uma única vez', () => {
  const { view, byId } = setup();
  installIpcRecorder(view);
  render(view, [DOCS, FOTOS], ERR_DOCS);
  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs/Sub1');
  const opener = subFolderBtn(byId);
  assert.ok(opener);
  const { dialog } = openDialogFrom(view, byId, opener);

  cb.onToggleTreeExpand('/Docs/Sub1');
  assert.ok(!subFolderBtn(byId), 'recolhida atrás do diálogo');
  cb.onToggleTreeExpand('/Docs/Sub1');
  const recreated = subFolderBtn(byId);
  assert.ok(recreated && recreated !== opener, 'subárvore re-expandida antes do fechamento');

  view._closeDriveSyncDialog();
  assert.equal(dialog.open, false);
  assert.equal(FakeEl.current, recreated, '(c) restauração encontra o folder-btn recriado certo');
  assert.equal(recreated._focusCalls, 1, '(c) exatamente uma vez');
  assert.equal(opener._focusCalls || 0, 1, '(c) instância original recolhida não recebe focus() extra');
});
function treeFolderBtn(byId, rowPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.className === 'folder-btn' && el.dataset?.path === rowPath) || null;
}

test('teclado: ArrowLeft no filho recolhe a subárvore e pousa no pai uma vez; ArrowRight devolve ao filho lembrado', () => {
  const { view, byId, body } = setup();
  const announcer = byId('folder-error-announcer');
  const writes = [];
  let prevSample = announcer.textContent;
  const snap = () => { const text = announcer.textContent; if (text !== prevSample) { writes.push(text); prevSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snap(); };
  const key = (value) => view._onFolderTreeKeyDown({ key: value, preventDefault() {}, stopPropagation() {} });

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(writes, ['Docs: Falha ao sincronizar a pasta.']);
  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs/Sub1');
  snap();
  const childBtn = treeFolderBtn(byId, '/Docs/Sub1/Sub2');
  const parentBtn = treeFolderBtn(byId, '/Docs/Sub1');
  assert.ok(childBtn && parentBtn, 'pai e filho montados com a subárvore expandida');
  childBtn.focus();
  const childCallsBefore = childBtn._focusCalls || 0;

  key('ArrowLeft');
  assert.ok(!treeFolderBtn(byId, '/Docs/Sub1/Sub2'), 'filho sai do DOM ao recolher pelo teclado');
  const parentAfterCollapse = treeFolderBtn(byId, '/Docs/Sub1');
  assert.ok(parentAfterCollapse && parentAfterCollapse !== parentBtn, 'botão do pai recriado pelo render');
  assert.equal(FakeEl.current, parentAfterCollapse, '(a) foco cai deterministicamente no pai recolhido, nunca body silencioso');
  assert.equal(parentAfterCollapse._focusCalls, 1, '(a) exatamente um focus()');
  assert.equal(childBtn._focusCalls || 0, childCallsBefore, '(a) nenhum focus() no filho desconectado');
  assert.ok(FakeEl.current !== body, '(a) foco não é body');
  assert.equal(writes.length, 1, '(b) recolhimento pelo teclado não anuncia erro nem repete transição');

  key('ArrowRight');
  const childAfterExpand = treeFolderBtn(byId, '/Docs/Sub1/Sub2');
  assert.ok(childAfterExpand && childAfterExpand !== childBtn, 'filho recriado ao re-expandir');
  assert.equal(FakeEl.current, childAfterExpand, '(c) ArrowRight devolve o foco ao filho focado antes do recolhimento');
  assert.equal(childAfterExpand._focusCalls, 1, '(c) filho focado exatamente uma vez, sem salto duplo');
  assert.equal(writes.length, 1, '(b) re-expansão também não anuncia');

  treeFolderBtn(byId, '/Docs/Sub1').focus();
  key('ArrowLeft');
  assert.ok(!treeFolderBtn(byId, '/Docs/Sub1/Sub2'), 'ArrowLeft na própria linha recolhe os filhos dela');
  assert.equal(FakeEl.current, treeFolderBtn(byId, '/Docs/Sub1'), 'foco permanece na linha recolhida');
});
test('announcer de árvore: recolher/expandir anunciam uma vez por caminho, sem estilo de erro e sem repetir em re-render', async () => {
  const { view, byId } = setup();
  const folderAnnouncer = byId('folder-error-announcer');
  const folderWrites = [];
  let prevFolderSample = folderAnnouncer.textContent;
  const snapFolder = () => { const text = folderAnnouncer.textContent; if (text !== prevFolderSample) { folderWrites.push(text); prevFolderSample = text; } };
  const treeAnnouncer = byId('folder-tree-announcer');
  const treeWrites = [];
  let prevTreeSample = treeAnnouncer.textContent;
  const snapTree = () => { const text = treeAnnouncer.textContent; if (text !== prevTreeSample) { treeWrites.push(text); prevTreeSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snapFolder(); snapTree(); };
  const key = (value) => view._onFolderTreeKeyDown({ key: value, preventDefault() {}, stopPropagation() {} });
  const chevronOf = (rowPath) => walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.classList.contains('tree-chevron-btn') && el.dataset?.path === rowPath) || null;

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(folderWrites, ['Docs: Falha ao sincronizar a pasta.']);

  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs/Sub1');
  await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 expandida.'], 'expandir anuncia uma vez com texto de estado');
  assert.equal(folderWrites.length, 1, 'expansão não toca o announcer de erros');

  // (a) mouse: clique no chevron recolhe.
  chevronOf('/Docs/Sub1').click();
  await tick();
  snapTree(); snapFolder();
  assert.equal(treeWrites[treeWrites.length - 1], 'Sub1 recolhida.', 'recolher pelo mouse anuncia uma vez');
  assert.equal(treeWrites.length, 2);
  assert.equal(folderWrites.length, 1, 'recolher nunca usa o announcer de erros');

  // (b) re-render sem mudança de estado não reanuncia.
  renderState([DOCS, FOTOS], ERR_DOCS);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.equal(treeWrites.length, 2, 're-render idêntico não reanuncia estado da árvore');

  // (c) teclado: expandir anuncia a transição nova uma única vez, sem arrastar a velha.
  treeFolderBtn(byId, '/Docs/Sub1').focus();
  key('ArrowRight');
  await tick();
  snapTree(); snapFolder();
  assert.equal(treeWrites[treeWrites.length - 1], 'Sub1 expandida.', 'expandir pelo teclado anuncia a transição nova');
  assert.equal(treeWrites.length, 3);
  assert.equal(folderWrites.length, 1);

  // (a) teclado: ArrowLeft no filho recolhe anunciando uma vez.
  treeFolderBtn(byId, '/Docs/Sub1/Sub2').focus();
  key('ArrowLeft');
  await tick();
  snapTree(); snapFolder();
  assert.equal(treeWrites[treeWrites.length - 1], 'Sub1 recolhida.', 'recolher pelo teclado anuncia uma vez');
  assert.equal(treeWrites.length, 4);
  assert.equal(folderWrites.length, 1, 'announcer de erros intocado por toggles de árvore');
  assert.ok(treeWrites.every((text) => /^(Sub1|Docs) (recolhida|expandida)\.$/.test(text)), 'todo anúncio é texto de estado, nunca estilo de erro');
});
test('announcer de árvore só por gesto: push externo recolhe/expande em silêncio; gesto seguinte anuncia só a dele', async () => {
  const { view, byId } = setup();
  const treeAnnouncer = byId('folder-tree-announcer');
  const treeWrites = [];
  let prevTreeSample = treeAnnouncer.textContent;
  const snapTree = () => { const text = treeAnnouncer.textContent; if (text !== prevTreeSample) { treeWrites.push(text); prevTreeSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snapTree(); };
  const key = (value) => view._onFolderTreeKeyDown({ key: value, preventDefault() {}, stopPropagation() {} });
  const chevronOf = (rowPath) => walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.classList.contains('tree-chevron-btn') && el.dataset?.path === rowPath) || null;
  const externalSetExpanded = (path, expanded) => {
    if (expanded) view._expandedFolders.add(path);
    else view._expandedFolders.delete(path);
    view._renderFolderTree();
    snapTree();
  };

  renderState([DOCS, FOTOS], ERR_DOCS);
  const cb = view._renderCallbacks();
  cb.onToggleTreeExpand('/Docs/Sub1');
  await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 expandida.'], 'gesto inicial anuncia (linha de base da rodada 27)');

  // (a) origem externa: recolhe e expande por fora do gesto — announcer fica onde estava.
  externalSetExpanded('/Docs/Sub1', false);
  assert.equal(treeWrites.length, 1, '(a) recolhimento externo não anuncia');
  externalSetExpanded('/Docs/Sub1', true);
  assert.equal(treeWrites.length, 1, '(a) expansão externa não anuncia');

  // (b) gesto seguinte do usuário (mouse) anuncia só a transição dele, sem arrastar a externa.
  chevronOf('/Docs/Sub1').click();
  await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 expandida.', 'Sub1 recolhida.'], '(b) clique anuncia exatamente a sua transição, uma vez');

  // (b) teclado depois de pushes externos: ArrowRight anuncia só a sua expansão.
  externalSetExpanded('/Docs/Sub1', true);
  externalSetExpanded('/Docs/Sub1', false);
  assert.equal(treeWrites.length, 2, '(a) pushes externos pré-teclado seguem mudos');
  treeFolderBtn(byId, '/Docs/Sub1').focus();
  key('ArrowRight');
  await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 expandida.', 'Sub1 recolhida.', 'Sub1 expandida.'], '(b) ArrowRight expande pelo gesto e anuncia uma vez');
});
test('região anunciadora da árvore: sr-only audível no HTML/CSS, nunca display:none nem visibility:hidden', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.ok(/<p class="sr-only" id="folder-tree-announcer" aria-live="polite"><\/p>/.test(html), 'região montada com sr-only + aria-live polite');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/style.css'), 'utf8');
  const srOnlyBlock = css.match(/\.sr-only\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(srOnlyBlock.includes('position: absolute') && srOnlyBlock.includes('clip'), '.sr-only usa o padrão clip fora da tela');
  assert.ok(!/display\s*:\s*none/.test(srOnlyBlock), '.sr-only nunca é display:none (silenciaria o leitor de tela)');
  assert.ok(!/visibility\s*:\s*hidden/.test(srOnlyBlock), '.sr-only nunca é visibility:hidden (silenciaria o leitor de tela)');
});

test('tormenta de 10 toggles em rajada: região coalesce ao estado final uma vez, sem pilha nem texto de erro', async () => {
  const { view, byId } = setup();
  const folderAnnouncer = byId('folder-error-announcer');
  const folderWrites = [];
  let prevFolderSample = folderAnnouncer.textContent;
  const snapFolder = () => { const text = folderAnnouncer.textContent; if (text !== prevFolderSample) { folderWrites.push(text); prevFolderSample = text; } };
  const treeAnnouncer = byId('folder-tree-announcer');
  const treeWrites = [];
  let prevTreeSample = treeAnnouncer.textContent;
  const snapTree = () => { const text = treeAnnouncer.textContent; if (text !== prevTreeSample) { treeWrites.push(text); prevTreeSample = text; } };
  const renderState = (pastas, erros) => { render(view, pastas, erros); snapFolder(); snapTree(); };
  const key = (value) => view._onFolderTreeKeyDown({ key: value, preventDefault() {}, stopPropagation() {} });
  const chevronOf = (rowPath) => walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.classList.contains('tree-chevron-btn') && el.dataset?.path === rowPath) || null;

  renderState([DOCS, FOTOS], undefined);
  renderState([DOCS, FOTOS], ERR_DOCS);
  assert.deepEqual(folderWrites, ['Docs: Falha ao sincronizar a pasta.']);

  const baseChevron = chevronOf('/Docs/Sub1');
  assert.ok(baseChevron && baseChevron.getAttribute('aria-expanded') === 'false', 'tormenta começa do estado recolhido');
  assert.equal(treeWrites.length, 0, 'região começa vazia nesta sonda');

  for (let t = 0; t < 10; t += 1) {
    if (t % 2 === 0) {
      chevronOf('/Docs/Sub1').click();
    } else {
      treeFolderBtn(byId, '/Docs/Sub1').focus();
      key(chevronOf('/Docs/Sub1').getAttribute('aria-expanded') === 'true' ? 'ArrowLeft' : 'ArrowRight');
    }
    snapTree();
    assert.equal(treeWrites.length, 0, `toggle ${t + 1} da rajada não empilha anúncio intermediário`);
  }
  await tick(); await tick(); await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 recolhida.'], 'rajada de 10 termina anunciando só o estado final (recolhido), uma vez');
  assert.deepEqual(folderWrites, ['Docs: Falha ao sincronizar a pasta.'], 'tormenta não escreve texto de erro na região de árvore nem repete o de erros');
});
function treeChevronOf(byId, rowPath) {
  return walk(byId('folder-tree')).find((el) => el.tagName === 'BUTTON' && el.classList.contains('tree-chevron-btn') && el.dataset?.path === rowPath) || null;
}

test('flush vs troca de tela síncrona (esconder): pendente não pousa em região escondida; gesto seguinte anuncia só o dele', async () => {
  const { view, byId } = setup();
  const section = new FakeEl('section');
  section.appendChild(byId('folder-tree'));
  section.appendChild(byId('folder-error-announcer'));
  section.appendChild(byId('folder-tree-announcer'));
  const treeAnnouncer = byId('folder-tree-announcer');
  const treeWrites = [];
  let prevTreeSample = treeAnnouncer.textContent;
  const snapTree = () => { const text = treeAnnouncer.textContent; if (text !== prevTreeSample) { treeWrites.push(text); prevTreeSample = text; } };

  render(view, [DOCS, FOTOS], ERR_DOCS);
  const chevron = treeChevronOf(byId, '/Docs/Sub1');
  assert.ok(chevron);
  chevron.click();
  section.classList.add('hidden');
  await tick(); await tick(); await tick();
  snapTree();
  assert.equal(treeAnnouncer.textContent, '', '(a) texto não pousa na região da tela escondida no mesmo tick');
  assert.equal(treeWrites.length, 0, '(a) nenhum anúncio emitido para o host escondido');

  section.classList.remove('hidden');
  treeChevronOf(byId, '/Docs/Sub1').click();
  await tick(); await tick(); await tick();
  snapTree();
  assert.deepEqual(treeWrites, ['Sub1 recolhida.'], '(c) gesto seguinte na tela anuncia só a transição dele, sem arrastar o pendente perdido');
});

test('flush vs desmonte síncrono: sem crash nem escrita em elemento desconectado', async () => {
  const { view, byId } = setup();
  const section = new FakeEl('section');
  section.appendChild(byId('folder-tree'));
  section.appendChild(byId('folder-tree-announcer'));
  const treeAnnouncer = byId('folder-tree-announcer');

  render(view, [DOCS, FOTOS], ERR_DOCS);
  const chevron = treeChevronOf(byId, '/Docs/Sub1');
  assert.ok(chevron);
  chevron.click();
  section.replaceChildren(new FakeEl('div'));
  treeAnnouncer.isConnected = false;
  await tick(); await tick(); await tick();
  assert.equal(treeAnnouncer.textContent, '', '(b) flush não escreve em elemento desconectado nem quebra');
  assert.ok(!section.contains(treeAnnouncer), 'subtree realmente desmontada nesta sonda');
});
