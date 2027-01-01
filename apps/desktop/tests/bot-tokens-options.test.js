'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_STORE = path.join(ROOT, 'src', 'main', 'config-store.js');
const { OptionsManager } = require('../src/engine/options-manager');

async function withMockedElectron(encryptionAvailable, fn) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bot-userdata-'));
  const mockElectron = {
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buffer) => buffer.toString('utf8').replace(/^enc:/, ''),
    },
  };
  const origLoad = Module._load;
  Module._load = function patched(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  delete require.cache[CONFIG_STORE];
  try {
    return await fn({ userData, store: require(CONFIG_STORE) });
  } finally {
    Module._load = origLoad;
    delete require.cache[CONFIG_STORE];
  }
}

function makeOptionsManager(initialCfg = {}) {
  let cfg = { ...initialCfg };
  const propagatedTokens = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-optmgr-'));
  const manager = new OptionsManager({
    dataDir,
    getConfig: () => cfg,
    saveConfig: (next) => { cfg = { ...next }; },
    getServer: () => null,
    getMounter: () => ({ cacheDir: path.join(dataDir, 'cache'), letter: '' }),
    getStatus: () => 'desconectado',
    getVaultStatus: () => 'bloqueado',
    hasApi: () => true,
    setMiniaturas: () => {},
    setBotTokens: (tokens) => propagatedTokens.push(tokens),
    mount: async () => {},
    unmount: async () => {},
    startServer: async () => {},
    emit: () => {},
    log: () => {},
  });
  return { manager, getConfig: () => cfg, propagatedTokens };
}

function createOptionsViewHarness() {
  const optionsSrc = fs.readFileSync(
    path.join(ROOT, 'renderer', 'modules', 'options-view.js'),
    'utf8',
  );
  const elements = new Map();
  const texts = new Map();

  const makeEl = (id, value = '') => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      id,
      value: String(value),
      placeholder: '',
      min: '',
      max: '',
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
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      emit(type, event = {}) {
        for (const fn of listeners.get(type) || []) {
          fn({ target: el, ...event });
        }
      },
      click() {
        if (typeof el.onclick === 'function') el.onclick();
        el.emit('click');
      },
      querySelectorAll() {
        return [];
      },
    };
    elements.set(id, el);
    return el;
  };

  for (const id of [
    'optAutoMount', 'optAutoStart', 'optThumbnails', 'optCache', 'optPartMib',
    'optPartMibValue', 'optTransfers', 'optTransfersFloodNotice', 'btnTransfMinus',
    'btnTransfPlus', 'btnCacheUp', 'btnCacheDown', 'btnSaveOptions', 'btnBackup',
    'btnOpenDataDir', 'btnClearPreviews', 'btnClearSyncCache', 'btnLogout',
    'optBotTokensBadge', 'optBotTokensStatus',
    'btnAddBotRow', 'btnSaveBotTokens', 'btnClearBotTokens',
  ]) {
    makeEl(id);
  }
  elements.get('optCache').value = '10';
  elements.get('optTransfers').value = '4';

  const sandbox = {
    TeleVaultUI: { Formatters: { bytes: (n) => `${n} B` } },
    document: {
      activeElement: null,
      createElement: (tag) => {
        const listeners = new Map();
        const attrs = new Map();
        const node = {
          tagName: tag.toUpperCase(), type: '', className: '', value: '', checked: false, placeholder: '', textContent: '', dataset: {}, children: [],
          setAttribute(k, v) { attrs.set(k, String(v)); },
          getAttribute(k) { return attrs.get(k); },
          addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
          emit(type, ev = {}) { for (const fn of listeners.get(type) || []) fn({ target: node, ...ev }); },
          append(...items) { node.children.push(...items); },
        };
        return node;
      },
      createDocumentFragment: () => ({
        tagName: '#FRAGMENT',
        children: [],
        append(...items) { this.children.push(...items); },
        appendChild(item) { this.children.push(item); return item; },
      }),
    },
    setTimeout,
    clearTimeout,
  };
  const optionsTuningSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'options-tuning.js'), 'utf8');
  const optionsBotsSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'options-bots.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(optionsTuningSrc, sandbox);
  vm.runInContext(optionsBotsSrc, sandbox);
  vm.runInContext(optionsSrc, sandbox);

  let currentOpts = { transfersSimultaneas: 4, partSizeMib: 20, botTokenCount: 0, botTokensMasked: [] };
  const savedPayloads = [];
  const toasts = [];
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
        if (Array.isArray(payload.bots)) {
          const maskedBots = payload.bots.map((b, idx) => ({
            id: b.id || `bot-${idx + 1}`,
            name: b.name || `Bot ${idx + 1}`,
            tokenMasked: b.token ? `${b.token.slice(0, 4)}...${b.token.slice(-4)}` : '1111...9999',
            hasToken: true,
            enabled: b.enabled !== false,
          }));
          currentOpts = {
            ...currentOpts,
            botTokenCount: maskedBots.length,
            botTokensMasked: maskedBots.map((b) => b.tokenMasked),
            bots: maskedBots,
          };
        }
        return {
          tuning: payload.tuning,
          botTokenCount: currentOpts.botTokenCount,
          botTokensMasked: currentOpts.botTokensMasked,
          bots: currentOpts.bots,
        };
      }
      return null;
    },
  };
  const view = new sandbox.TeleVaultUI.OptionsView({
    dom,
    ipc,
    toast: { show: (msg) => toasts.push(msg) },
  });
  view.bind();

  return {
    OptionsView: sandbox.TeleVaultUI.OptionsView,
    view,
    elements,
    texts,
    savedPayloads,
    toasts,
    setOpts(next) {
      currentOpts = next;
    },
  };
}

test('config-store cifra botTokens em botTokensEnc com safeStorage e nao grava em claro', async () => {
  await withMockedElectron(true, async ({ userData, store }) => {
    const file = path.join(userData, 'config.json');
    const tokens = ['111111:ABC_SECRET_ONE', '222222:DEF_SECRET_TWO'];
    store.saveConfig({ file, data: { apiId: '1', botTokens: tokens } });
    await store.flushConfigSaves();

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.botTokens, undefined, 'botTokens nao pode ser gravado em claro com safeStorage ativo');
    assert.equal(typeof raw.botTokensEnc, 'string');

    const loaded = store.loadConfig(file);
    assert.deepEqual(loaded.data.botTokens, tokens);
    assert.equal(loaded.data.botTokensEnc, undefined);
  });

  await withMockedElectron(false, async ({ userData, store }) => {
    const file = path.join(userData, 'config.json');
    const blob = Buffer.from('enc:["333:SECRET"]', 'utf8').toString('base64');
    fs.writeFileSync(file, JSON.stringify({ botTokensEnc: blob }));

    const loaded = store.loadConfig(file);
    assert.equal(loaded.data.botTokens, undefined);
    assert.equal(loaded.data.botTokensEnc, blob);

    store.saveConfig({ file, data: loaded.data });
    await store.flushConfigSaves();
    const rewritten = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rewritten.botTokensEnc, blob);
  });
});

test('OptionsManager expoe apenas botTokenCount/botTokensMasked e propaga botTokens ao engine', async () => {
  const { manager, getConfig, propagatedTokens } = makeOptionsManager({
    botTokens: ['111111:SECRET_ALPHA_9999'],
  });

  const initial = manager.read();
  assert.equal(initial.botTokenCount, 1);
  assert.equal(initial.botTokensMasked.length, 1);
  assert.equal(initial.botTokensMasked[0].includes('SECRET_ALPHA'), false);
  assert.equal('botTokens' in initial, false);

  const updated = await manager.apply({
    botTokens: ['111111:SECRET_ALPHA_9999', '222222:SECRET_BETA_8888', '111111:SECRET_ALPHA_9999'],
  });
  assert.equal(updated.botTokenCount, 2);
  assert.equal(updated.botTokensMasked.length, 2);
  assert.deepEqual(getConfig().botTokens, ['111111:SECRET_ALPHA_9999', '222222:SECRET_BETA_8888']);
  assert.deepEqual(propagatedTokens.at(-1), ['111111:SECRET_ALPHA_9999', '222222:SECRET_BETA_8888']);

  // Unrelated option save must preserve existing botTokens.
  await manager.apply({ autoMount: false });
  assert.deepEqual(getConfig().botTokens, ['111111:SECRET_ALPHA_9999', '222222:SECRET_BETA_8888']);

  // Explicit clear empties botTokens.
  const cleared = await manager.apply({ botTokens: [] });
  assert.equal(cleared.botTokenCount, 0);
  assert.deepEqual(cleared.botTokensMasked, []);
  assert.deepEqual(propagatedTokens.at(-1), []);
});

test('OptionsView configura repetidor de bots, preserva existentes ao adicionar e limpa todos', async () => {
  const { OptionsView, view, elements, texts, savedPayloads, setOpts } = createOptionsViewHarness();
  const repeaterChildren = [];

  const host = {
    id: 'optBotRepeaterList',
    replaceChildren(...items) {
      repeaterChildren.length = 0;
      for (const item of items) {
        if (item && item.children && item.tagName === '#FRAGMENT') repeaterChildren.push(...item.children);
        else repeaterChildren.push(item);
      }
    },
  };
  elements.set('optBotRepeaterList', host);

  assert.deepEqual(
    Array.from(OptionsView.parseBotTokens('111:AAA, 222:BBB\n111:AAA\n  333:CCC  ')),
    ['111:AAA', '222:BBB', '333:CCC'],
  );

  setOpts({
    transfersSimultaneas: 4,
    partSizeMib: 20,
    botTokenCount: 1,
    botTokensMasked: ['1111...9999'],
    bots: [{ id: 'bot-1', name: 'Bot Alpha', tokenMasked: '1111...9999', hasToken: true, enabled: true }],
  });
  await view.load();
  assert.equal(texts.get('optBotTokensBadge'), '1 bot');
  assert.match(texts.get('optBotTokensStatus') || '', /Bot Alpha/);
  assert.equal(repeaterChildren.length, 1);

  // Add second bot row without wiping Bot Alpha
  elements.get('btnAddBotRow').emit('click');
  assert.equal(repeaterChildren.length, 2);
  repeaterChildren[1].children[0].value = 'Bot Beta';
  repeaterChildren[1].children[0].emit('input');
  repeaterChildren[1].children[1].value = '555555:TOKEN_TWO';
  repeaterChildren[1].children[1].emit('input');
  const firstEnabled = repeaterChildren[0].children[2].children[0];
  firstEnabled.checked = false;
  firstEnabled.emit('change');

  elements.get('btnSaveBotTokens').emit('click');
  await new Promise((r) => setImmediate(r));

  assert.equal(savedPayloads.at(-1).bots.length, 2);
  assert.equal(savedPayloads.at(-1).bots[0].id, 'bot-1');
  assert.equal(savedPayloads.at(-1).bots[0].token, '');
  assert.equal(savedPayloads.at(-1).bots[0].enabled, false);
  assert.equal(savedPayloads.at(-1).bots[1].enabled, true);
  assert.equal(savedPayloads.at(-1).bots[1].token, '555555:TOKEN_TWO');
  assert.equal(texts.get('optBotTokensBadge'), '2 bots');
  assert.match(texts.get('optBotTokensStatus') || '', /desativado manualmente/);

  elements.get('btnClearBotTokens').emit('click');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(Array.from(savedPayloads.at(-1).bots), []);
  assert.equal(texts.get('optBotTokensBadge'), '0 bots');
  assert.match(texts.get('optBotTokensStatus') || '', /Nenhum bot configurado/);
});

test('index.html contem repetidor acessivel para bots e nota sobre administradores do canal', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  assert.match(html, /id="optBotRepeaterList"/);
  assert.match(html, /id="btnAddBotRow"/);
  assert.match(html, /id="btnSaveBotTokens"/);
  assert.match(html, /id="btnClearBotTokens"/);
  assert.match(html, /administradores do canal privado/i);
});

test('OptionsView agenda auto-save ao digitar em #optTransfers sem esperar blur ou Enter', async () => {
  const { elements, savedPayloads } = createOptionsViewHarness();
  const inp = elements.get('optTransfers');
  inp.value = '10';
  inp.emit('input');

  assert.equal(savedPayloads.length, 0, 'nao deve salvar sincronamente antes do debounce');
  await new Promise((r) => setTimeout(r, 480));

  assert.equal(savedPayloads.length, 1, 'deve disparar salvarOpcoes automaticamente apos debounce');
  assert.equal(savedPayloads[0].transfersSimultaneas, 10);
});
