'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');
const HTML_PATH = path.join(RENDERER_DIR, 'index.html');
const APP_PATH = path.join(RENDERER_DIR, 'app.js');

const htmlSource = fs.readFileSync(HTML_PATH, 'utf8');
const rendererScripts = [...htmlSource.matchAll(/<script\s+(?:type="module"\s+)?src="([^"]+)"/g)].map((m) => {
  const relPath = m[1];
  return {
    relPath: `renderer/${relPath}`,
    source: fs.readFileSync(path.join(RENDERER_DIR, relPath), 'utf8'),
  };
});
const appSource = rendererScripts.map((s) => s.source).join('\n');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/**
 * Minimal HTML tree parser sufficient for ID, class, data-* and descendant selector queries.
 */
function parseHtmlDom(html) {
  const byId = new Map();
  const allElements = [];

  function makeClassList(el) {
    return {
      add(...tokens) {
        const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        for (const t of tokens) if (t) set.add(t);
        el.className = Array.from(set).join(' ');
      },
      remove(...tokens) {
        const drop = new Set(tokens);
        el.className = String(el.className || '')
          .split(/\s+/)
          .filter((c) => c && !drop.has(c))
          .join(' ');
      },
      toggle(token, force) {
        const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        const has = set.has(token);
        const next = force === undefined ? !has : Boolean(force);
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

  function matchesSimpleSelector(el, simple) {
    if (!el || !el.tagName) return false;
    let rest = simple.trim();
    if (!rest) return false;

    const attrMatches = [];
    rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, dq, sq, bare) => {
      attrMatches.push({ name: name.trim(), value: dq ?? sq ?? bare });
      return '';
    });

    const idMatches = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
      idMatches.push(id);
      return '';
    });

    const classMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classMatches.push(cls);
      return '';
    });

    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName !== tag) return false;
    for (const id of idMatches) {
      if (el.id !== id) return false;
    }
    for (const cls of classMatches) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const attr of attrMatches) {
      const actual = el.getAttribute(attr.name);
      if (actual === null || actual === undefined) return false;
      if (attr.value !== undefined && String(actual) !== String(attr.value)) return false;
    }
    return true;
  }

  function matchesCompoundSelector(el, selector) {
    const parts = selector.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;

    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimpleSelector(cur, parts[i])) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function queryInSubtree(root, selector, firstOnly) {
    const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    function walk(node) {
      for (const child of node.children) {
        if (selectors.some((sel) => matchesCompoundSelector(child, sel))) {
          out.push(child);
          if (firstOnly) return true;
        }
        if (walk(child) && firstOnly) return true;
      }
      return false;
    }
    walk(root);
    return firstOnly ? (out[0] || null) : out;
  }

  function createElementNode(tagName) {
    const attrs = new Map();
    const dataset = {};
    const listeners = new Map();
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
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      scrollHeight: 0,
      src: '',
      href: '',
      title: '',
      setAttribute(name, val) {
        const key = String(name);
        const str = String(val);
        attrs.set(key, str);
        if (key === 'id') el.id = str;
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
        for (const n of nodes) {
          if (n && typeof n === 'object') el.appendChild(n);
        }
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
        const arr = listeners.get(ev?.type) || [];
        for (const fn of arr) fn(ev);
      },
      click() {
        if (typeof el.onclick === 'function') el.onclick({ target: el, currentTarget: el, preventDefault() {} });
        el.dispatchEvent({ type: 'click', target: el, currentTarget: el, preventDefault() {} });
      },
      focus() {},
      closest(sel) {
        let cur = el;
        while (cur && cur.tagName) {
          if (matchesCompoundSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return queryInSubtree(el, sel, true);
      },
      querySelectorAll(sel) {
        return queryInSubtree(el, sel, false);
      },
    };
    el.classList = makeClassList(el);
    return el;
  }

  const root = createElementNode('#root');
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
        if (stack[i].tagName === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const el = createElementNode(tag);
    const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      const name = am[1];
      if (name === '/') continue;
      const val = am[2] ?? am[3] ?? am[4] ?? '';
      el.setAttribute(name, val);
    }

    if (el.id) byId.set(el.id, el);
    allElements.push(el);
    stack[stack.length - 1].appendChild(el);

    if (!selfClosing) stack.push(el);
  }

  return { root, byId, allElements, createElementNode };
}

function extractAppIdReferences(source) {
  const ids = new Set();

  // $('id'), document.getElementById('id'), dom.byId('id'), dom.setText('id', ...), dom.toggleHidden('id', ...), store.showScreen('id')
  for (const re of [
    /\$\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g,
    /document\.getElementById\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g,
    /\bbyId\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g,
    /\bsetText\(\s*['"]([A-Za-z0-9_-]+)['"]/g,
    /\btoggleHidden\(\s*['"]([A-Za-z0-9_-]+)['"]/g,
    /\bshowScreen\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g,
  ]) {
    let m;
    while ((m = re.exec(source)) !== null) ids.add(m[1]);
  }

  // querySelector('#id...') / querySelectorAll('#id...') / dom.query('#id...')
  const qsStringRe = /(?:querySelector(?:All)?|\b_dom\.query(?:All)?)\(\s*(['"`])([^'"`]+)\1\s*\)/g;
  let qsm;
  while ((qsm = qsStringRe.exec(source)) !== null) {
    const idTokenRe = /#([A-Za-z0-9_-]+)/g;
    let tm;
    while ((tm = idTokenRe.exec(qsm[2])) !== null) ids.add(tm[1]);
  }

  // SCREEN_MAP = { ...: 'screenId' }
  const screenMapRe = /\bSCREEN_MAP\s*=\s*\{([\s\S]*?)\}/g;
  let smm;
  while ((smm = screenMapRe.exec(source)) !== null) {
    const valRe = /:\s*['"]([A-Za-z0-9_-]+)['"]/g;
    let vm2;
    while ((vm2 = valRe.exec(smm[1])) !== null) ids.add(vm2[1]);
  }

  // Keydown pairing arrays: [['phoneInput', 'btnSendCode'], ...]
  const keydownPairRe = /\[\s*['"]([A-Za-z0-9_-]+)['"]\s*,\s*['"]([A-Za-z0-9_-]+)['"]\s*\]\s*(?:,|\])/g;
  const keydownBlockRe = /pairs\s*=\s*\[([\s\S]*?)\]/g;
  let kb;
  while ((kb = keydownBlockRe.exec(source)) !== null) {
    let pm;
    while ((pm = keydownPairRe.exec(kb[1])) !== null) {
      ids.add(pm[1]);
      ids.add(pm[2]);
    }
  }

  // clearAllPasswords -> clearInputs(...)
  const limparMatch = source.match(/clearAllPasswords\s*\(\)\s*\{([\s\S]*?)\}/);
  assert.ok(limparMatch, 'clearAllPasswords must exist in renderer modules');
  const strRe = /['"]([A-Za-z0-9_-]+)['"]/g;
  let lm;
  while ((lm = strRe.exec(limparMatch[1])) !== null) ids.add(lm[1]);

  // _syncDpapiOption('chkId', 'dicaId', ...)
  const syncRe = /_syncDpapiOption\(\s*['"]([A-Za-z0-9_-]+)['"]\s*,\s*['"]([A-Za-z0-9_-]+)['"]/g;
  let sm;
  while ((sm = syncRe.exec(source)) !== null) {
    ids.add(sm[1]);
    ids.add(sm[2]);
  }

  // new KeyImportFlow({ ...Id: '...' })
  const vincularRe = /new\s+KeyImportFlow\(\s*\{([\s\S]*?)\}/g;
  let vmMatch;
  while ((vmMatch = vincularRe.exec(source)) !== null) {
    const valRe = /:\s*['"]([A-Za-z0-9_-]+)['"]/g;
    let im;
    while ((im = valRe.exec(vmMatch[1])) !== null) ids.add(im[1]);
  }

  return ids;
}

test('todos os IDs referenciados em renderer/app.js existem em renderer/index.html', () => {
  const dom = parseHtmlDom(htmlSource);
  const referencedIds = extractAppIdReferences(appSource);

  assert.ok(referencedIds.size > 50, `esperava >50 IDs extraidos, obteve ${referencedIds.size}`);

  const missing = [];
  for (const id of referencedIds) {
    if (!dom.byId.has(id)) missing.push(id);
  }

  assert.deepEqual(
    missing,
    [],
    `IDs referenciados em renderer/app.js ausentes em renderer/index.html: ${missing.join(', ')}`
  );
});

test('seletores estaticos de document.querySelector/All existem em renderer/index.html', () => {
  const dom = parseHtmlDom(htmlSource);
  const dynamicRuntimeOnly = new Set(['.aud-row']);

  const qsRe = /document\.querySelector(?:All)?\(\s*['"]([^'"]+)['"]\s*\)/g;
  const unmatched = [];
  let m;
  while ((m = qsRe.exec(appSource)) !== null) {
    const sel = m[1].trim();
    if (dynamicRuntimeOnly.has(sel)) continue;
    const found = dom.root.querySelectorAll(sel);
    if (found.length === 0) unmatched.push(sel);
  }

  assert.deepEqual(
    unmatched,
    [],
    `Seletores estaticos sem correspondencia em renderer/index.html: ${unmatched.join(', ')}`
  );
});

test('carregamento de renderer/app.js sobre renderer/index.html e renders iniciais nao geram TypeError de DOM nulo', async () => {
  const dom = parseHtmlDom(htmlSource);
  const docListeners = new Map();
  let stateCallback = null;

  const doc = {
    getElementById(id) {
      return dom.byId.get(id) || null;
    },
    querySelector(sel) {
      return dom.root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return dom.root.querySelectorAll(sel);
    },
    createElement(tag) {
      return dom.createElementNode(tag);
    },
    createElementNS(_ns, tag) {
      return dom.createElementNode(tag);
    },
    createDocumentFragment() {
      return { _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } };
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    body: dom.root.querySelector('body') || dom.root,
    documentElement: dom.root.querySelector('html') || dom.root,
  };

  const apiMock = {
    aoMudarEstado(cb) { stateCallback = cb; },
    // a6f9128 added the preserved-profile warning channel; app.ts:71 subscribes to it.
    aoAvisoPerfilAntigo() {},
    // Native Explorer context-menu Open forwards a SyncRoot-relative path to the renderer.
    aoAbrirArquivoNoTeleVault() {},
    // preload.buildApi() always exposes rendererStartupReady (app.ts:74 calls it).
    rendererStartupReady() {},
    aoErro() {},
    aoIntegridade() {},
    async estado() {
      return {
        loggedIn: false,
        authStage: 'wait_phone',
        vault: { state: 'sem-cofre', canRemember: true, remembered: false, remoteLocked: false },
        telemetry: { indexItemsCount: 0, clientId: 'test', dcLabel: 'DC1' },
        brand: { appName: 'TeleVault', tagline: 'Drive', channelTitle: 'TeleVault', volumeLabel: 'TeleVault' },
        stats: { bytes: 0, files: 0, dirs: 0 },
        freeLetters: ['T', 'U', 'V'],
        transfers: [],
        transferHistory: [],
        activity: [],
        logs: [],
      };
    },
    async letras() { return ['T', 'U', 'V']; },
    async auditoriaEventos() { return { events: [], metrics: {} }; },
    async auditoriaVerificar() { return { ok: true, checked: 0 }; },
    async auditoriaExportar() { return { cancelled: true }; },
    async conversas() { return []; },
    async opcoes() { return {}; },
    async salvarApi() { return true; },
    async vaultConfigurar() { return true; },
    async vaultDesbloquear() { return true; },
    async vaultBloquear() { return true; },
    async vaultTrocarSenha() { return true; },
    async vaultExportarChave() { return { cancelled: true }; },
    async vaultImportarChave() { return { cancelled: true }; },
    async enviarCodigo() { return true; },
    async entrar() { return true; },
    async senha() { return true; },
    async qrIniciar() { return {}; },
    async qrCancelar() { return true; },
    async pararReconexao() { return true; },
    async limparPrevias() { return true; },
    async montar() { return true; },
    async desmontar() { return true; },
    async instalarWinfsp() { return true; },
    async backup() { return true; },
    async salvarSync() { return true; },
    async sincronizar() { return true; },
    async verificarFaltantesSync() { return true; },
    async buscarMudancas() { return true; },
    async reativarPasta() { return true; },
    async sair() { return true; },
    async abrirDados() { return true; },
    async salvarOpcoes() { return true; },
    async verificarIntegridade() { return { ok: true }; },
    async criarCanalPasta() { return true; },
    async limparHistoricoTransferencias() { return true; },
    async exportarLogs() { return { cancelled: true }; },
    async checkForUpdates() { return { ok: true }; },
    async installUpdate() { return true; },
    winMinimize() {},
    winMaximize() {},
    winClose() {},
    abrirUnidade() {},
  };

  const noopTimer = () => 1;
  const winObj = { api: apiMock, addEventListener() {}, removeEventListener() {} };
  winObj.window = winObj;
  const context = vm.createContext({
    document: doc,
    window: winObj,
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: noopTimer,
    clearTimeout() {},
    setInterval: noopTimer,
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
  });

  for (const script of rendererScripts) {
    vm.runInContext(script.source, context, { filename: script.relPath });
  }

  // Aguarda promise inicial de estado() e valida renderizacao em todos os estados do cofre
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof stateCallback, 'function', 'api.aoMudarEstado deve registrar render');

  for (const vaultState of ['sem-cofre', 'bloqueado', 'desbloqueado']) {
    stateCallback({
      status: vaultState === 'desbloqueado' ? 'montado' : 'conectado',
      loggedIn: true,
      mounted: vaultState === 'desbloqueado',
      letter: 'T',
      vault: { state: vaultState, canRemember: true, remembered: false, remoteLocked: vaultState === 'bloqueado' },
      telemetry: { indexItemsCount: 3, clientId: '123', dcLabel: 'DC2' },
      brand: { appName: 'TeleVault', tagline: 'Drive', channelTitle: 'TeleVault', volumeLabel: 'TeleVault' },
      stats: { bytes: 1024, files: 1, dirs: 1 },
      freeLetters: ['T', 'U', 'V'],
      transfers: [],
      transferHistory: [],
      activity: [],
      logs: [],
    });
    assert.equal(dom.byId.get('screenDrive').classList.contains('hidden'), false, 'screenDrive deve estar visivel quando logado');
  }

  // Verifica que loggedIn=false exibe screenLogin sem ocultar todas as .screen
  stateCallback({
    loggedIn: false,
    status: 'desconectado',
    hasApi: true,
    vault: { state: 'sem-cofre', canRemember: true, remembered: false, remoteLocked: false },
    telemetry: { indexItemsCount: 0, clientId: 'test', dcLabel: 'DC1' },
    brand: { appName: 'TeleVault', tagline: 'Drive', channelTitle: 'TeleVault', volumeLabel: 'TeleVault' },
    stats: { bytes: 0, files: 0, dirs: 0 },
    freeLetters: ['T', 'U', 'V'],
    transfers: [],
    transferHistory: [],
    activity: [],
    logs: [],
  });
  assert.equal(dom.byId.get('screenLogin').classList.contains('hidden'), false, 'screenLogin deve estar visivel quando nao logado');
});
