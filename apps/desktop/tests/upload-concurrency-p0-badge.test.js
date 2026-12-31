'use strict';
// P0 Vektor (iii): renderer badge must show active (!queued) separately from
// queued, so 'Uploads (887)' cannot recur silently. Renders the REAL compiled
// TransfersView._renderHeaderCounts with a fixture: 2 active + 18 queued.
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
    this.style = {};
    this.textContent = '';
    const classes = new Set();
    this.classList = {
      add: (...t) => t.forEach((x) => classes.add(x)),
      remove: (...t) => t.forEach((x) => classes.delete(x)),
      toggle: (token, force) => { const on = force === undefined ? !classes.has(token) : Boolean(force); if (on) classes.add(token); else classes.delete(token); return on; },
      contains: (token) => classes.has(token),
    };
  }
  setAttribute() {}
  getAttribute() { return null; }
  addEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
}

function loadView() {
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
    setInterval: () => 1, clearInterval: () => {},
    document: {
      createElement: () => new FakeEl(),
      createElementNS: () => new FakeEl(),
      createDocumentFragment: () => new FakeEl(),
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
  load('renderer/modules/transfers-view.js');
  const view = Object.create(context.TeleVaultUI.TransfersView.prototype);
  view._dom = dom;
  return { view, byId };
}

test('badge: 2 ativos (!queued) + 18 queued renderiza separados e nunca soma 20', () => {
  const { view, byId } = loadView();
  const active = { id: 'a', type: 'enviando', name: 'run.bin' };
  const queuedItem = () => ({ id: Math.random().toString(36), type: 'enviando', name: 'q.bin', queued: true });
  const uploads = [active, { ...active, id: 'b', name: 'run2.bin' }, ...Array.from({ length: 18 }, queuedItem)];
  const state = {
    activity: uploads,
    transfersSimultaneas: 2,
    telemetry: { pendingSyncCount: 18, queuedUploads: 18, transferSpeedBps: 0 },
    sync: { faltantesSync: { totalFaltantes: 235 } },
    mounted: { letter: 'T' },
  };
  view._renderHeaderCounts(state, uploads, [], uploads, [], [], []);
  const badge = byId('ftUploads').textContent;
  assert.equal(badge, 'Uploads (2)', 'rótulo mostra apenas a contagem de envios ativos; fila permanece no KPI separado');
  assert.equal(byId('kpiTransfQueued').textContent, '235', 'KPI mostra todos os arquivos faltantes, nao apenas PUTs admitidos');
  assert.equal(byId('nPendingSync').textContent, '235 para sincronizar');
  assert.equal(byId('transfConcurrencyLabel').textContent, '2 simultâneas');
  assert.equal(byId('nActiveTransfers').textContent, '2 ativas', 'ATIVAS conta so trabalho em execucao');
  assert.equal(byId('kpiTransfActive').textContent, '2', 'KPI ativas idem');
});
