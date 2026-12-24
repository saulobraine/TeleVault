'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..');
const RENDERER_DIR = path.join(ROOT, 'renderer');
const HTML_PATH = path.join(RENDERER_DIR, 'index.html');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function createDomHarness() {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const byId = new Map();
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
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => { ids.push(id); return ''; });
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });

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
      scrollTop: 0,
      scrollHeight: 420,
      get textContent() {
        if (el.children.length === 0) return _textContent;
        return _textContent + el.children.map((c) => c.textContent || '').join('');
      },
      set textContent(val) {
        _textContent = String(val ?? '');
        el.children = [];
      },
      title: '',
      onclick: null,
      onchange: null,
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
      replaceWith(next) {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) {
          next.parentElement = el.parentElement;
          el.parentElement.children.splice(idx, 1, next);
        }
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
          if (typeof n === 'string') _textContent += n;
          else if (n && typeof n === 'object') el.appendChild(n);
        }
      },
      replaceChildren(...nodes) {
        _textContent = '';
        el.children = [];
        for (const n of nodes) if (n && typeof n === 'object') el.appendChild(n);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const eventObj = { preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el, ...ev };
        if (ev?.type === 'click' && typeof el.onclick === 'function') el.onclick(eventObj);
        if (ev?.type === 'change' && typeof el.onchange === 'function') el.onchange(eventObj);
        for (const fn of listeners.get(ev?.type) || []) fn(eventObj);
        return true;
      },
      click() { el.dispatchEvent({ type: 'click' }); },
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
    activeElement: null,
  };

  return { html, root, byId, doc };
}

function loadRuntime(harness, apiOverrides = {}) {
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
          hasApi: true,
          vault: { status: 'desbloqueado', canRemember: true, remembered: false, remoteLocked: false },
          mounted: { letter: '', mode: 'cfapi', mountPath: 'C:\\Users\\Baggute\\TeleVault' },
          mountMode: 'cfapi',
          syncRootPath: 'C:\\Users\\Baggute\\TeleVault',
          brand: { appName: 'TeleVault', tagline: 'Cofre criptografado', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.4.0' },
          stats: { bytes: 4096, files: 2, dirs: 1 },
          telemetry: { dcLabel: 'DC4 Amsterdam', pingMs: 24, categories: { fotos: 1, videos: 0, audio: 0, docs: 1, binarios: 0, outros: 0 } },
          activity: [],
          transferHistory: [],
          log: [],
        },
      };
    },
    async opcoes() { return { ok: true, data: {} }; },
    async letras() { return { ok: true, data: ['T'] }; },
    async conversas() { return { ok: true, data: [] }; },
    async auditoriaEventos(opts) {
      calls.push({ method: 'auditoriaEventos', args: [opts] });
      return { ok: true, data: { events: [], metrics: {} } };
    },
    async auditoriaExportar(opts) {
      calls.push({ method: 'auditoriaExportar', args: [opts] });
      return { ok: true, data: { cancelled: false, fileName: 'auditoria.json', count: 1 } };
    },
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

  const win = { api, innerWidth: 1280, innerHeight: 1024, addEventListener() {}, removeEventListener() {} };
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
    confirm: () => true,
    console,
    Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, RegExp, Error, TypeError, URL,
  });

  for (const rel of scriptPaths) {
    const src = fs.readFileSync(path.join(RENDERER_DIR, rel), 'utf8');
    vm.runInContext(src, ctx, { filename: `renderer/${rel}` });
  }

  return { ctx, calls, clipboard, emitState: (s) => stateCb && stateCb(s) };
}

module.exports = { createDomHarness, loadRuntime };
