'use strict';

// Characterization locks for thumbnail cache keying (round 9 probe):
// the key is `${path}|${thumbnailVersion || mtime:size}` and the producer's
// thumbnailVersion is a content hash (fileId+size+mtime+parts), so any real
// replacement changes the key and refetches; identical metadata is a hit by
// design (identical indexed content), keeping the clean hit path IPC-free.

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
    this.src = '';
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
  click() {}
  focus() {}
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
}

function makeView() {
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
  load('renderer/modules/files-renderers.js');
  load('renderer/modules/files-view.js');

  const backend = { calls: 0, byPath: new Map() };
  const view = Object.create(context.TeleVaultUI.FilesView.prototype);
  view._thumbnailCache = new context.TeleVaultUI.ThumbnailResultCache(128);
  view._thumbnailRequests = new Map();
  view._thumbnailActiveCount = 0;
  view._thumbnailQueue = [];
  view._maxConcurrentThumbnails = 8;
  view._thumbnailSequence = 0;
  view._ipc = {
    raw: {
      getFileThumbnail: async (p) => {
        backend.calls += 1;
        const cur = backend.byPath.get(p);
        return { ok: true, data: { found: true, dataUrl: `data:image/png;base64,${cur.tag}`, version: cur.version } };
      },
      cancelFileThumbnail: () => {},
    },
  };
  return { view, backend };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function loadTag(view, entry) {
  const target = new FakeEl('div');
  view._loadThumbnail(entry, target);
  await tick(); await tick();
  const img = target.children[0];
  return img ? img.src.split(',')[1] : '(none)';
}

test('thumbnail: substituição com mtime novo busca a imagem nova', async () => {
  const { view, backend } = makeView();
  backend.byPath.set('/Docs/a.png', { tag: 'AAA', version: undefined });
  const e1 = { path: '/Docs/a.png', type: 'file', name: 'a.png', mtime: 100, size: 10 };
  assert.equal(await loadTag(view, e1), 'AAA');
  backend.byPath.set('/Docs/a.png', { tag: 'BBB', version: undefined });
  assert.equal(await loadTag(view, { ...e1, mtime: 200 }), 'BBB');
  assert.equal(backend.calls, 2);
});

test('thumbnail: mesmo mtime com tamanho diferente busca a imagem nova', async () => {
  const { view, backend } = makeView();
  backend.byPath.set('/Docs/b.png', { tag: 'AAA', version: undefined });
  const e1 = { path: '/Docs/b.png', type: 'file', name: 'b.png', mtime: 100, size: 10 };
  assert.equal(await loadTag(view, e1), 'AAA');
  backend.byPath.set('/Docs/b.png', { tag: 'BBB', version: undefined });
  assert.equal(await loadTag(view, { ...e1, size: 999 }), 'BBB');
  assert.equal(backend.calls, 2);
});

test('thumbnail: arquivo recriado com thumbnailVersion nova busca a imagem nova', async () => {
  const { view, backend } = makeView();
  backend.byPath.set('/Docs/c.png', { tag: 'AAA', version: 'v1' });
  const e1 = { path: '/Docs/c.png', type: 'file', name: 'c.png', thumbnailVersion: 'v1', mtime: 100, size: 10 };
  assert.equal(await loadTag(view, e1), 'AAA');
  backend.byPath.set('/Docs/c.png', { tag: 'CCC', version: 'v2' });
  assert.equal(await loadTag(view, { ...e1, thumbnailVersion: 'v2' }), 'CCC');
  assert.equal(backend.calls, 2);
});

test('thumbnail: metadata idêntica (mesma versão do produtor) é hit IPC-free por desenho', async () => {
  const { view, backend } = makeView();
  backend.byPath.set('/Docs/c.png', { tag: 'AAA', version: 'v1' });
  const e1 = { path: '/Docs/c.png', type: 'file', name: 'c.png', thumbnailVersion: 'v1', mtime: 100, size: 10 };
  assert.equal(await loadTag(view, e1), 'AAA');
  backend.byPath.set('/Docs/c.png', { tag: 'CCC', version: 'v1' });
  assert.equal(await loadTag(view, e1), 'AAA', 'versão idêntica do produtor = mesmo conteúdo indexado');
  assert.equal(backend.calls, 1, 'hit limpo não dispara IPC');
});

test('thumbnail: versão da resposta consistente com o listing mantém hit no segundo load', async () => {
  const { view, backend } = makeView();
  backend.byPath.set('/Docs/e.png', { tag: 'AAA', version: 'v1' });
  const e1 = { path: '/Docs/e.png', type: 'file', name: 'e.png', thumbnailVersion: 'v1', mtime: 100, size: 10 };
  assert.equal(await loadTag(view, e1), 'AAA');
  assert.equal(await loadTag(view, e1), 'AAA');
  assert.equal(backend.calls, 1);
});
