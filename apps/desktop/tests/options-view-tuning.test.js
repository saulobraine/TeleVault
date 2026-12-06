'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createOptionsHarness({ initialOpts = null } = {}) {
  const optionsSrc = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'modules', 'options-view.js'),
    'utf8',
  );

  const elements = new Map();
  const texts = new Map();

  const makeEl = (id, value = '', min = '', max = '') => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      id,
      value: String(value),
      min: String(min),
      max: String(max),
      checked: false,
      textContent: '',
      dataset: {},
      style: {},
      classList: {
        toggle(cls, force) {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
            return;
          }
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains(cls) {
          return classes.has(cls);
        },
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
      },
      getAttribute(name) {
        return attrs.get(name);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      emit(type, event = {}) {
        for (const fn of listeners.get(type) || []) {
          fn({ target: el, ...event });
        }
      },
      querySelectorAll() {
        return [];
      },
    };
    elements.set(id, el);
    return el;
  };

  makeEl('optAutoMount', '');
  makeEl('optAutoStart', '');
  makeEl('optThumbnails', '');
  makeEl('optCache', '10', '1', '500');
  makeEl('optPartMib', '20', '1', '2048');
  makeEl('optPartMibValue', '');
  makeEl('optTransfers', '4', '1', '100');
  const floodNotice = makeEl('optTransfersFloodNotice', '');
  floodNotice.classList.toggle('hidden', true);

  makeEl('btnTransfMinus', '');
  makeEl('btnTransfPlus', '');
  makeEl('btnCacheUp', '');
  makeEl('btnCacheDown', '');
  makeEl('btnSaveOptions', '');
  makeEl('btnBackup', '');
  makeEl('btnOpenDataDir', '');
  makeEl('btnClearPreviews', '');
  makeEl('btnClearSyncCache', '');
  makeEl('btnLogout', '');

  makeEl('optLanes', '2', '1', '8');
  makeEl('optPartSize', '512', '64', '2048');
  makeEl('optMinInterval', '170', '0', '60000');
  makeEl('optStartInterval', '250', '0', '60000');
  makeEl('optMaxInterval', '1000', '0', '60000');
  makeEl('optFloodInterval', '250', '0', '60000');
  makeEl('optFloodMargin', '2500', '0', '60000');
  makeEl('optJitter', '100', '0', '60000');
  makeEl('optCooldown', '5000', '0', '600000');
  makeEl('optIncreaseFactor', '2', '1', '10');
  makeEl('optDecayFactor', '0.85', '0.5', '1');
  makeEl('optDecayEvery', '6', '1', '1000');
  makeEl('optReadParallelism', '4', '1', '16');
  makeEl('optMsgCacheTtl', '30', '1', '1440');
  makeEl('optPrewarmWorkers', '3', '0', '8');
  makeEl('optPrewarmMaxFiles', '300', '0', '5000');
  makeEl('optPrewarmMaxQueue', '600', '0', '20000');
  makeEl('optPrewarmBatch', '100', '1', '100');

  const sandbox = {
    TeleVaultUI: { Formatters: { bytes: (n) => `${n} B` } },
    setTimeout,
    clearTimeout,
  };
  const optionsTuningSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'options-tuning.js'), 'utf8');
  const optionsBotsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'options-bots.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(optionsTuningSrc, sandbox);
  vm.runInContext(optionsBotsSrc, sandbox);
  vm.runInContext(optionsSrc, sandbox);

  const savedPayloads = [];
  let currentOpts = initialOpts;
  const dom = {
    byId: (id) => elements.get(id) || null,
    queryAll: () => [],
    setText(id, text) {
      texts.set(id, text);
      const el = elements.get(id);
      if (el) el.textContent = text;
    },
  };
  const ipc = {
    raw: { abrirDados() {} },
    async call(_btn, method, payload) {
      if (method === 'opcoes') return currentOpts;
      if (method === 'salvarOpcoes') {
        savedPayloads.push(payload);
        return { tuning: payload.tuning };
      }
      return null;
    },
  };
  const toast = { show() {} };
  const view = new sandbox.TeleVaultUI.OptionsView({ dom, ipc, toast });
  view.bind();

  return {
    OptionsView: sandbox.TeleVaultUI.OptionsView,
    view,
    elements,
    texts,
    savedPayloads,
    setOpts(next) {
      currentOpts = next;
    },
  };
}

test('OptionsView.clampTransfers suporta 1 a 100 e exibe aviso nao bloqueante acima de 10', async () => {
  const { OptionsView, view, elements, savedPayloads, setOpts } = createOptionsHarness();

  assert.equal(OptionsView.clampTransfers(1), 1);
  assert.equal(OptionsView.clampTransfers(10), 10);
  assert.equal(OptionsView.clampTransfers(42), 42);
  assert.equal(OptionsView.clampTransfers(100), 100);
  assert.equal(OptionsView.clampTransfers(250), 100);
  assert.equal(OptionsView.clampTransfers(-3), 1);

  setOpts({ transfersSimultaneas: 15, partSizeMib: 20 });
  await view.load();
  assert.equal(elements.get('optTransfers').value, '15');
  assert.equal(elements.get('optTransfersFloodNotice').classList.contains('hidden'), false);

  elements.get('optTransfers').value = '10';
  elements.get('optTransfers').emit('input');
  assert.equal(elements.get('optTransfersFloodNotice').classList.contains('hidden'), true);

  elements.get('optTransfers').value = '11';
  elements.get('optTransfers').emit('change');
  assert.equal(elements.get('optTransfersFloodNotice').classList.contains('hidden'), false);
  assert.equal(savedPayloads.at(-1).transfersSimultaneas, 11);
});

test('OptionsView slider de tamanho da parte logica suporta 1 a 2048 MB com valor legivel', async () => {
  const { view, elements, texts, savedPayloads, setOpts } = createOptionsHarness();

  setOpts({ transfersSimultaneas: 4, partSizeMib: 1024 });
  await view.load();
  assert.equal(elements.get('optPartMib').value, '1024');
  assert.match(texts.get('optPartMibValue') || '', /1024 MB/);
  assert.match(texts.get('optPartMibValue') || '', /1\.0 GB/);

  elements.get('optPartMib').value = '2048';
  elements.get('optPartMib').emit('change');
  assert.equal(elements.get('optPartMib').value, '2048');
  assert.match(texts.get('optPartMibValue') || '', /2048 MB/);
  assert.match(texts.get('optPartMibValue') || '', /2\.0 GB/);
  assert.equal(savedPayloads.at(-1).partSizeMib, 2048);

  elements.get('optPartMib').value = '1';
  elements.get('optPartMib').emit('change');
  assert.equal(texts.get('optPartMibValue'), '1 MB');
  assert.equal(savedPayloads.at(-1).partSizeMib, 1);
});

test('OptionsView._applyTuning preserva partSizeKib persistido sem resetar para 512 ao reabrir Opcoes', async () => {
  const { view, elements, setOpts } = createOptionsHarness();

  setOpts({
    transfersSimultaneas: 4,
    partSizeMib: 20,
    tuning: { partSizeKib: 2048, uploadLanes: 4 },
  });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '2048');
  assert.equal(elements.get('optLanes').value, '4');

  // Reopening Opcoes when tuning is omitted or partial must not reset partSizeKib to 512.
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20 });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '2048');

  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: { uploadLanes: 3 } });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '2048');
  assert.equal(elements.get('optLanes').value, '3');
});

test('index.html expoe slider 1-2048 MB, transfers 1-100 e aviso acessivel de FLOOD_WAIT', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'index.html'),
    'utf8',
  );
  assert.match(html, /<input[^>]*id="optPartMib"[^>]*type="range"[^>]*min="1"[^>]*max="2048"/);
  assert.match(html, /<input[^>]*id="optTransfers"[^>]*min="1"[^>]*max="100"/);
  assert.match(html, /id="optTransfersFloodNotice"[^>]*role="alert"/);
});
