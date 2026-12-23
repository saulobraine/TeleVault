'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');
const HTML_PATH = path.join(RENDERER_DIR, 'index.html');
const CSS_PATH = path.join(RENDERER_DIR, 'style.css');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function createDomHarness() {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const byId = new Map();
  const allElements = [];
  const docListeners = new Map();

  function makeClassList(el) {
    return {
      add(...tokens) {
        const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        for (const t of tokens) if (t) set.add(t);
        el.className = Array.from(set).join(' ');
      },
      remove(...tokens) {
        const drop = new Set(tokens);
        el.className = String(el.className || '').split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
      },
      toggle(token, force) {
        const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        const next = force === undefined ? !set.has(token) : Boolean(force);
        if (next) set.add(token);
        else set.delete(token);
        el.className = Array.from(set).join(' ');
        return next;
      },
      contains(token) {
        return String(el.className || '').split(/\s+/).includes(token);
      },
    };
  }

  function matchesSimple(el, simple) {
    if (!el || !el.tagName) return false;
    let rest = simple.trim();
    if (!rest) return false;

    const attrs = [];
    rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, dq, sq, bare) => {
      attrs.push({ name: name.trim(), value: dq ?? sq ?? bare });
      return '';
    });
    const ids = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
      ids.push(id);
      return '';
    });
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return '';
    });

    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName !== tag) return false;
    for (const id of ids) if (el.id !== id) return false;
    for (const cls of classes) if (!el.classList.contains(cls)) return false;
    for (const a of attrs) {
      const actual = el.getAttribute(a.name);
      if (actual === null || actual === undefined) return false;
      if (a.value !== undefined && String(actual) !== String(a.value)) return false;
    }
    return true;
  }

  function matchesCompound(el, selector) {
    const parts = selector.trim().split(/\s+/).filter(Boolean);
    if (!parts.length || !matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function querySubtree(node, selector, firstOnly) {
    const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    function walk(cur) {
      for (const child of cur.children) {
        if (selectors.some((sel) => matchesCompound(child, sel))) {
          out.push(child);
          if (firstOnly) return true;
        }
        if (walk(child) && firstOnly) return true;
      }
      return false;
    }
    walk(node);
    return firstOnly ? (out[0] || null) : out;
  }

  function makeEl(tagName) {
    const attrs = new Map();
    const dataset = {};
    const listeners = new Map();
    let _textContent = '';
    const el = {
      tagName: String(tagName).toLowerCase(),
      id: '',
      className: '',
      children: [],
      parentElement: null,
      style: new Proxy({}, { set: (t, k, v) => { t[k] = v; return true; } }),
      dataset,
      value: '',
      checked: false,
      disabled: false,
      type: '',
      get textContent() {
        if (el.children.length === 0) return _textContent;
        return _textContent + el.children.map((c) => c.textContent || '').join('');
      },
      set textContent(val) {
        _textContent = String(val ?? '');
        el.children = [];
      },
      innerHTML: '',
      title: '',
      files: [],
      onclick: null,
      getBoundingClientRect: () => ({ left: 40, top: 40, right: 200, bottom: 80, width: 160, height: 40 }),
      setAttribute(name, val) {
        const key = String(name);
        const str = String(val);
        attrs.set(key, str);
        if (key === 'id') { el.id = str; byId.set(str, el); }
        else if (key === 'class') el.className = str;
        else if (key === 'type') el.type = str;
        else if (key === 'value') el.value = str;
        else if (key.startsWith('data-')) {
          const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          dataset[camel] = str;
        }
      },
      getAttribute(name) {
        if (name === 'id') return el.id || null;
        if (name === 'class') return el.className || null;
        return attrs.has(name) ? attrs.get(name) : null;
      },
      removeAttribute(name) {
        attrs.delete(name);
        if (name === 'disabled') el.disabled = false;
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
      appendChild(child) {
        if (!child) return child;
        if (child._isFragment) {
          for (const c of child.children) el.appendChild(c);
          return child;
        }
        child.parentElement = el;
        el.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') el.textContent += n;
          else if (n && typeof n === 'object') el.appendChild(n);
        }
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) if (n && typeof n === 'object') el.appendChild(n);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const eventObj = { preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el, clientX: 100, clientY: 120, ...ev };
        if (ev?.type === 'click' && typeof el.onclick === 'function') el.onclick(eventObj);
        for (const fn of listeners.get(ev?.type) || []) fn(eventObj);
        return true;
      },
      click() {
        el.dispatchEvent({ type: 'click' });
      },
      focus() {},
      contains(target) {
        if (target === el) return true;
        return el.children.some((c) => c.contains(target));
      },
      closest(sel) {
        let cur = el;
        while (cur && cur.tagName) {
          if (matchesCompound(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return querySubtree(el, sel, true); },
      querySelectorAll(sel) { return querySubtree(el, sel, false); },
    };
    el.classList = makeClassList(el);
    return el;
  }

  const root = makeEl('#root');
  const stack = [root];
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const tagRe = /<(\/?)([A-Za-z0-9-]+)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(stripped)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const rawAttrs = match[3] || '';
    const selfClosing = rawAttrs.trim().endsWith('/') || VOID_TAGS.has(tag);

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag) { stack.length = i; break; }
      }
      continue;
    }

    const el = makeEl(tag);
    const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      if (am[1] === '/') continue;
      el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
    }
    if (el.id) byId.set(el.id, el);
    allElements.push(el);
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing) stack.push(el);
  }

  const doc = {
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => querySubtree(root, sel, true),
    querySelectorAll: (sel) => querySubtree(root, sel, false),
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of docListeners.get(ev.type) || []) fn({ preventDefault() {}, stopPropagation() {}, target: root, ...ev });
    },
    body: querySubtree(root, 'body', true) || root,
    documentElement: querySubtree(root, 'html', true) || root,
  };

  return { html, root, byId, doc, makeEl };
}

function loadRendererRuntime(harness, apiOverrides = {}, windowOverrides = {}) {
  const scriptPaths = [...harness.html.matchAll(/<script\s+(?:type="module"\s+)?src="([^"]+)"/g)].map((m) => m[1]);
  const calls = [];
  const clipboard = [];
  let stateCb = null;

  const api = new Proxy({
    aoMudarEstado(cb) { stateCb = cb; },
    aoErro() {},
    aoIntegridade() {},
    async estado() {
      return {
        ok: true,
        data: {
          status: 'montado',
          vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
          mounted: { letter: 'T', mode: 'cfapi', mountPath: 'C:\\Users\\Baggute\\TeleVault' },
          mountMode: 'cfapi',
          syncRootPath: 'C:\\Users\\Baggute\\TeleVault',
          partSizeMib: 20,
          brand: { appName: 'TeleVault', tagline: 'Cofre criptografado', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.4.0' },
          user: { id: '8910', name: 'Baggute' },
          telemetry: { dcLabel: 'DC4 Amsterdam', pingMs: 28, ramBytes: 50 * 1024 * 1024, cacheUsedBytes: 2 * 1024 ** 3, cacheMaxBytes: 10 * 1024 ** 3, categories: { fotos: 3, videos: 1, audio: 0, docs: 2, binarios: 1, outros: 1 } },
          stats: { bytes: 1024, files: 8, dirs: 2 },
          sync: { pastas: [{ chave: 'p1', path: '/Vault_Projetos_Dev', title: 'Vault_Projetos_Dev', arquivos: 3, bytes: 2048 }] },
          activity: [],
          transferHistory: [],
          updateStatus: { state: 'idle', version: null, error: null },
        },
      };
    },
    async listarArquivos(dir) {
      calls.push({ method: 'listarArquivos', args: [dir] });
      return { ok: true, data: { path: dir || '/', entries: [] } };
    },
    async opcoes() { return { ok: true, data: {} }; },
    async letras() { return { ok: true, data: ['T'] }; },
    async conversas() { return { ok: true, data: [] }; },
    async auditoriaEventos() { return { ok: true, data: { events: [], metrics: {} } }; },
    async checkForUpdates() { return { ok: true, data: { state: 'idle' } }; },
    ...apiOverrides,
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return async (...args) => {
        calls.push({ method: String(prop), args });
        return { ok: true, data: true };
      };
    },
  });

  const win = {
    api,
    innerWidth: 1280,
    innerHeight: 1024,
    addEventListener() {},
    removeEventListener() {},
    ...windowOverrides,
  };
  win.window = win;

  const ctx = vm.createContext({
    document: harness.doc,
    window: win,
    navigator: { clipboard: { writeText: async (txt) => { clipboard.push(txt); } } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      if (id && typeof id.unref === 'function') id.unref();
      return id;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    console,
    Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    URL,
    confirm: () => true,
  });

  for (const rel of scriptPaths) {
    const src = fs.readFileSync(path.join(RENDERER_DIR, rel), 'utf8');
    vm.runInContext(src, ctx, { filename: `renderer/${rel}` });
  }

  return { ctx, win, calls, clipboard, emitState: (s) => stateCb && stateCb(s) };
}

test('Tokens & Chrome Global: paleta Stitch, fontes locais, footer 24px, zero emojis crus e popovers na titlebar/perfil', async () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const html = fs.readFileSync(HTML_PATH, 'utf8');

  for (const hex of ['#0f141b', '#0a0e15', '#181c23', '#1c2027', '#262a32', '#31353d', '#22e1ff', '#8fffb5', '#ffb4ab', '#3b494c']) {
    assert.ok(css.toLowerCase().includes(hex), `style.css deve declarar token Stitch ${hex}`);
  }
  assert.match(css, /fonts\/inter-latin\.woff2/);
  assert.match(css, /fonts\/jetbrains-mono-latin\.woff2/);
  assert.match(css, /\.statusbar\s*\{[^}]*height:\s*24px/i, 'footer .statusbar deve ter height fixa de 24px');

  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}⚡]/u, 'index.html nao deve conter emojis crus');
  assert.doesNotMatch(html, /https?:\/\/cdn\.|fonts\.googleapis\.com/i, 'index.html nao deve depender de CDN externa');

  const harness = createDomHarness();
  assert.ok(harness.doc.querySelector('[data-update-popover]'), 'titlebar deve conter [data-update-popover]');
  assert.ok(harness.doc.querySelector('[data-profile-popover]'), 'sidebar deve conter [data-profile-popover]');

  for (const needle of ['SOCKET MTPROTO', 'DC', 'LATÊNCIA', 'ENCRIPTAÇÃO', 'MEMÓRIA RAM', 'SINCRONIA']) {
    assert.ok(html.includes(needle), `footer deve exibir bloco ${needle}`);
  }

  loadRendererRuntime(harness);
  await new Promise((r) => setImmediate(r));

  const updBtn = harness.doc.querySelector('[data-update-trigger]');
  const updPop = harness.doc.querySelector('[data-update-popover]');
  assert.ok(updBtn && updPop, 'titlebar deve possuir trigger e popover de atualizacao');
  assert.equal(updPop.classList.contains('hidden'), true);
  updBtn.click();
  assert.equal(updPop.classList.contains('hidden'), false);
  assert.equal(updBtn.getAttribute('aria-expanded'), 'true');
  harness.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(updPop.classList.contains('hidden'), true);

  const profBtn = harness.doc.querySelector('[data-profile-trigger]');
  const profPop = harness.doc.querySelector('[data-profile-popover]');
  assert.ok(profBtn && profPop, 'sidebar deve possuir trigger e popover de perfil');
  assert.equal(profPop.classList.contains('hidden'), true);
  profBtn.click();
  assert.equal(profPop.classList.contains('hidden'), false);
  assert.equal(profBtn.getAttribute('aria-expanded'), 'true');
});

test('Etapa 1 Arquivos no Drive: estrutura Stitch, toggle Lista/Grade, cache NVMe, upload modal e menu de contexto Pasta vs Arquivo', async () => {
  const harness = createDomHarness();
  const requiredIds = [
    'folder-tree', 'category-filters', 'nvme-cache-usage', 'nvme-cache-bar',
    'btn-clear-nvme-cache', 'drive-breadcrumb', 'file-search', 'btn-view-list',
    'btn-view-grid', 'list-view-container', 'file-table-body', 'grid-view-container',
    'file-grid-body', 'btn-open-upload', 'drive-drop-overlay', 'upload-drop-modal',
    'file-context-menu', 'file-action-toast',
  ];
  for (const id of requiredIds) {
    assert.ok(harness.byId.get(id), `index.html deve conter #${id}`);
  }

  const contextCalls = [];
  const sampleEntries = [
    { name: 'Backups', path: '/Backups', type: 'dir', size: 0, mtime: Date.now(), itemCount: 4 },
    { name: 'Relatorio.pdf', path: '/Relatorio.pdf', type: 'file', size: 1024 * 1024 * 14, mtime: Date.now(), cached: true },
    { name: 'Demo.mp4', path: '/Demo.mp4', type: 'file', size: 1024 * 1024 * 120, mtime: Date.now(), cached: false },
  ];

  const runtime = loadRendererRuntime(
    harness,
    {
      async listarArquivos(dir) {
        return { ok: true, data: { path: dir || '/', entries: sampleEntries } };
      },
    },
    {
      televault: {
        async fileContextAction(payload) {
          contextCalls.push(payload);
          return { ok: true, message: `Acao ${payload.action} executada` };
        },
      },
    }
  );
  await new Promise((r) => setImmediate(r));

  // Abre aba Arquivos
  const navArquivos = harness.doc.querySelector('.nav[data-tela="arquivos"]');
  assert.ok(navArquivos, 'deve existir botao de navegacao para arquivos');
  navArquivos.click();
  await new Promise((r) => setImmediate(r));

  // Toggle Lista <-> Grade
  const listWrap = harness.byId.get('list-view-container');
  const gridWrap = harness.byId.get('grid-view-container');
  const btnList = harness.byId.get('btn-view-list');
  const btnGrid = harness.byId.get('btn-view-grid');
  assert.equal(listWrap.classList.contains('hidden'), false);
  assert.equal(gridWrap.classList.contains('hidden'), true);
  assert.ok(harness.byId.get('file-table-body').children.length >= 3, 'tabela deve renderizar os itens do diretorio');

  btnGrid.click();
  assert.equal(listWrap.classList.contains('hidden'), true);
  assert.equal(gridWrap.classList.contains('hidden'), false);
  assert.equal(btnGrid.getAttribute('aria-pressed'), 'true');
  assert.ok(harness.byId.get('file-grid-body').children.length >= 3, 'grade deve renderizar os cards dos itens');

  btnList.click();
  assert.equal(listWrap.classList.contains('hidden'), false);
  assert.equal(gridWrap.classList.contains('hidden'), true);

  // Filtro por categoria (Docs)
  const docsBtn = harness.doc.querySelector('#category-filters [data-cat="Docs"]');
  assert.ok(docsBtn, 'deve existir filtro Docs em #category-filters');
  docsBtn.click();
  assert.equal(harness.byId.get('file-table-body').children.length, 1, 'filtro Docs deve mostrar apenas Relatorio.pdf');
  harness.doc.querySelector('#category-filters [data-cat="Todos"]').click();

  // Menu de contexto por [data-row-menu-btn] em Pasta vs Arquivo
  const menuBtns = harness.doc.querySelectorAll('[data-row-menu-btn]');
  assert.ok(menuBtns.length >= 2, 'linhas devem conter botao [data-row-menu-btn]');

  const folderMenuBtn = menuBtns.find((b) => b.getAttribute('data-row-menu-btn') === 'Backups');
  assert.ok(folderMenuBtn, 'pasta Backups deve ter [data-row-menu-btn]');
  folderMenuBtn.click();

  const ctxMenu = harness.byId.get('file-context-menu');
  assert.equal(ctxMenu.classList.contains('hidden'), false, 'menu de contexto deve abrir ao clicar em more_vert');
  const folderMenuItems = ctxMenu.querySelectorAll('[role="menuitem"]').map((el) => el.textContent);
  assert.ok(folderMenuItems.some((t) => /Abrir pasta/i.test(t)), 'menu de pasta deve incluir Abrir pasta');
  assert.ok(folderMenuItems.some((t) => /Sincronizar pasta/i.test(t)), 'menu de pasta deve incluir Sincronizar pasta');

  const fileMenuBtn = menuBtns.find((b) => b.getAttribute('data-row-menu-btn') === 'Relatorio.pdf');
  assert.ok(fileMenuBtn, 'arquivo Relatorio.pdf deve ter [data-row-menu-btn]');
  fileMenuBtn.click();
  const fileMenuItems = ctxMenu.querySelectorAll('[role="menuitem"]');
  const fileLabels = fileMenuItems.map((el) => el.textContent);
  assert.ok(fileLabels.some((t) => /Manter neste dispositivo/i.test(t)), 'menu de arquivo deve incluir Manter em cache offline');
  assert.ok(fileLabels.some((t) => /Liberar espa[cç]o/i.test(t)), 'menu de arquivo deve incluir Liberar espaco');

  const pinItem = fileMenuItems.find((el) => /Manter neste dispositivo/i.test(el.textContent));
  pinItem.click();
  await new Promise((r) => setImmediate(r));
  assert.ok(contextCalls.length >= 1, 'acao do menu de contexto deve acionar window.televault.fileContextAction quando disponivel');
  assert.equal(harness.byId.get('file-action-toast').classList.contains('hidden'), false, 'toast #file-action-toast deve exibir feedback');

  // Selecao multipla
  const checkboxes = harness.doc.querySelectorAll('[data-select-path]');
  assert.ok(checkboxes.length >= 2, 'linhas devem suportar selecao multipla');
  checkboxes[0].checked = true;
  checkboxes[0].dispatchEvent({ type: 'change' });
  checkboxes[1].checked = true;
  checkboxes[1].dispatchEvent({ type: 'change' });
  const selBar = harness.byId.get('files-selection-bar');
  assert.ok(selBar && !selBar.classList.contains('hidden'), 'barra de selecao multipla deve aparecer quando itens estao marcados');

  // Cache NVMe widget
  assert.match(harness.byId.get('nvme-cache-usage').textContent, /2,0\s*\/\s*10\s*GB/i);
  harness.byId.get('btn-clear-nvme-cache').click();
  await new Promise((r) => setImmediate(r));
  assert.ok(runtime.calls.some((c) => c.method === 'nvmeCacheClear' || c.method === 'limparPrevias' || c.method === 'clearNvmeCache'));

  // Modal de upload
  harness.byId.get('btn-open-upload').click();
  assert.equal(harness.byId.get('upload-drop-modal').classList.contains('hidden'), false);
  harness.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(harness.byId.get('upload-drop-modal').classList.contains('hidden'), true);
});

test('Etapa 2 Transferencias: layout Stitch, sanfona expansivel com partsState e fallback sintetico por partSizeMib', async () => {
  const harness = createDomHarness();
  for (const id of ['pauseAllBtn', 'clearCompletedBtn', 'filterTabs', 'queueSearch', 'activityList']) {
    assert.ok(harness.byId.get(id), `index.html deve conter #${id}`);
  }

  const runtime = loadRendererRuntime(harness);
  await new Promise((r) => setImmediate(r));

  runtime.emitState({
    status: 'montado',
    brand: { appName: 'TeleVault', tagline: 'Cofre criptografado', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.4.0' },
    vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
    mounted: { letter: 'T', mode: 'cfapi', mountPath: 'C:\\Users\\Baggute\\TeleVault' },
    stats: { bytes: 1024, files: 2, dirs: 1 },
    partSizeMib: 20,
    telemetry: { dcLabel: 'DC4 Amsterdam', pingMs: 25, transferSpeedBps: 14_000_000, pendingSyncCount: 1, queuedUploads: 0 },
    activity: [
      {
        id: 'tx-parts',
        type: 'enviando',
        name: 'Backup_2026.tar.zst',
        path: '/Backups/Backup_2026.tar.zst',
        done: 25 * 1024 * 1024,
        total: 60 * 1024 * 1024,
        speedBps: 10_000_000,
        partsState: [
          { partIndex: 0, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 20 * 1024 * 1024, status: 'done', msgId: 901 },
          { partIndex: 1, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 5 * 1024 * 1024, status: 'uploading' },
          { partIndex: 2, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 0, status: 'error', error: 'FLOOD_WAIT' },
        ],
      },
      {
        id: 'tx-synth',
        type: 'baixando',
        name: 'ISO_Ubuntu.iso',
        path: '/ISOs/ISO_Ubuntu.iso',
        done: 25 * 1024 * 1024,
        total: 50 * 1024 * 1024,
        speedBps: 8_000_000,
      },
    ],
    transferHistory: [],
  });

  const activityList = harness.byId.get('activityList');
  const rows = activityList.querySelectorAll('.transfer-row');
  assert.equal(rows.length, 2, 'deve renderizar .transfer-row para cada transferencia');

  const accordions = activityList.querySelectorAll('[aria-expanded]');
  assert.equal(accordions.length, 2, 'ambas transferencias multi-parte devem ter botao de sanfona com aria-expanded');
  assert.equal(accordions[0].getAttribute('aria-expanded'), 'false');

  // Expande a primeira sanfona (com partsState real)
  accordions[0].click();
  assert.equal(accordions[0].getAttribute('aria-expanded'), 'true');
  const firstPanel = rows[0].querySelector('.transfer-parts-panel');
  assert.ok(firstPanel && !firstPanel.classList.contains('hidden'), 'painel de partes deve abrir ao expandir sanfona');
  const partRows = firstPanel.querySelectorAll('.transfer-part-row');
  assert.equal(partRows.length, 3, 'deve listar as 3 partes logicas de partsState');
  assert.ok(partRows[0].textContent.includes('Parte 01/3') && partRows[0].textContent.includes('Concluída'));
  assert.ok(partRows[1].textContent.includes('Parte 02/3') && partRows[1].textContent.includes('Enviando'));
  assert.ok(partRows[2].textContent.includes('Parte 03/3') && partRows[2].textContent.includes('Erro'));
  assert.ok(partRows[2].querySelector('[data-retry-part]'), 'parte com erro deve exibir botao Retentar parte');

  // Expande a segunda sanfona (fallback sintetico por partSizeMib=20 -> 50 MiB = 3 partes: 20, 20, 10)
  accordions[1].click();
  const secondPanel = rows[1].querySelector('.transfer-parts-panel');
  assert.ok(secondPanel && !secondPanel.classList.contains('hidden'));
  assert.equal(secondPanel.querySelectorAll('.transfer-part-row').length, 3, 'fallback sintetico de 50 MiB com partSizeMib=20 deve gerar 3 partes');

  // Re-render preserva sanfona expandida
  runtime.emitState({
    status: 'montado',
    brand: { appName: 'TeleVault', tagline: 'Cofre criptografado', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.4.0' },
    vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
    stats: { bytes: 1024, files: 1, dirs: 1 },
    partSizeMib: 20,
    telemetry: { transferSpeedBps: 12_000_000 },
    activity: [
      {
        id: 'tx-parts',
        type: 'enviando',
        name: 'Backup_2026.tar.zst',
        path: '/Backups/Backup_2026.tar.zst',
        done: 30 * 1024 * 1024,
        total: 60 * 1024 * 1024,
        speedBps: 10_000_000,
        partsState: [
          { partIndex: 0, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 20 * 1024 * 1024, status: 'done', msgId: 901 },
          { partIndex: 1, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 10 * 1024 * 1024, status: 'uploading' },
          { partIndex: 2, totalParts: 3, plainSize: 20 * 1024 * 1024, doneBytes: 0, status: 'error', error: 'FLOOD_WAIT' },
        ],
      },
    ],
    transferHistory: [],
  });
  const afterRerenderBtn = activityList.querySelector('.transfer-accordion-btn');
  const afterRerenderPanel = activityList.querySelector('.transfer-parts-panel');
  assert.equal(afterRerenderBtn.getAttribute('aria-expanded'), 'true', 'sanfona deve permanecer expandida apos re-render');
  assert.equal(afterRerenderPanel.classList.contains('hidden'), false, 'painel da sanfona deve permanecer visivel apos re-render');

  // Pausar tudo
  harness.byId.get('pauseAllBtn').click();
  await new Promise((r) => setImmediate(r));
  assert.ok(runtime.calls.some((c) => c.method === 'pausarTransferencia'));

  // Rótulo/estado derivam do estado real (manualPaused), não de flag local
  const pauseLabel = () => harness.byId.get('pauseAllLabel').textContent;
  const pauseBtn = () => harness.byId.get('pauseAllBtn');
  const baseState = {
    status: 'montado',
    vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
    stats: { bytes: 1024, files: 1, dirs: 1 },
    partSizeMib: 20,
    telemetry: { transferSpeedBps: 12_000_000 },
    transferHistory: [],
  };
  const transfer = (id, manualPaused) => ({ id, type: 'enviando', name: id + '.txt', path: '/' + id + '.txt', done: 1, total: 10, speedBps: 1000, paused: manualPaused, manualPaused });

  runtime.emitState({ ...baseState, activity: [transfer('tx-a', true), transfer('tx-b', true)] });
  assert.equal(pauseLabel(), 'Retomar tudo', 'tudo pausado no estado real deve mostrar Retomar tudo');
  assert.equal(pauseBtn().getAttribute('aria-pressed'), 'true');
  assert.equal(pauseBtn().disabled, false);

  runtime.emitState({ ...baseState, activity: [transfer('tx-a', true), transfer('tx-b', false)] });
  assert.equal(pauseLabel(), 'Pausar tudo', 'pausa mista não é pausa-geral');
  assert.equal(pauseBtn().getAttribute('aria-pressed'), 'false');

  runtime.emitState({ ...baseState, activity: [] });
  assert.equal(pauseBtn().disabled, true, 'sem itens pausáveis o botão fica desabilitado');
  assert.equal(pauseLabel(), 'Pausar tudo');
});

test('Pausar tudo não inverte o rótulo quando pausarTransferencia falha', async () => {
  const failingHarness = createDomHarness();
  const failingRuntime = loadRendererRuntime(failingHarness, {
    async pausarTransferencia() { return { ok: false, error: 'Servidor não disponível.' }; },
  });
  await new Promise((r) => setImmediate(r));

  failingRuntime.emitState({
    status: 'montado',
    vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
    stats: { bytes: 1024, files: 1, dirs: 1 },
    partSizeMib: 20,
    telemetry: { transferSpeedBps: 12_000_000 },
    transferHistory: [],
    activity: [{ id: 'tx-1', type: 'enviando', name: 'tx-1.txt', path: '/tx-1.txt', done: 1, total: 10, speedBps: 1000, paused: false, manualPaused: false }],
  });

  failingHarness.byId.get('pauseAllBtn').click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  assert.equal(failingHarness.byId.get('pauseAllLabel').textContent, 'Pausar tudo', 'falha no IPC não pode virar Retomar tudo');
  assert.equal(failingHarness.byId.get('pauseAllBtn').getAttribute('aria-pressed'), 'false');
});

test('Pausar transferência trata ok:false de domínio como falha, sem toast de sucesso', async () => {
  const harness = createDomHarness();
  const runtime = loadRendererRuntime(harness, {
    async pausarTransferencia() { return { ok: true, data: { ok: false, error: 'Servidor não disponível.' } }; },
  });
  await new Promise((r) => setImmediate(r));

  const item = { id: 'tx-9', type: 'enviando', name: 'tx-9.txt', path: '/tx-9.txt', done: 1, total: 10, speedBps: 1000, paused: false, manualPaused: false };
  runtime.emitState({
    status: 'montado',
    vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
    stats: { bytes: 1024, files: 1, dirs: 1 },
    partSizeMib: 20,
    telemetry: { transferSpeedBps: 12_000_000 },
    transferHistory: [],
    activity: [item],
  });

  harness.byId.get('pauseAllBtn').click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  const toaster = harness.doc.querySelector('.tv-toaster');
  assert.ok(toaster && toaster.textContent.includes('Não foi possível pausar as transferências.'), `esperava toast de erro, veio: ${toaster ? toaster.textContent : '(sem toast)'}`);
  assert.equal(harness.byId.get('pauseAllLabel').textContent, 'Pausar tudo');
});
