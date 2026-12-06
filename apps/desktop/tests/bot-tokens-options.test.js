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

function withMockedElectron(encryptionAvailable, fn) {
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
    return fn({ userData, store: require(CONFIG_STORE) });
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
    'optBotTokens', 'optBotTokensBadge', 'optBotTokensStatus',
    'btnSaveBotTokens', 'btnClearBotTokens',
  ]) {
    makeEl(id);
  }
  elements.get('optCache').value = '10';
  elements.get('optTransfers').value = '4';

  const sandbox = {
    TeleVaultUI: { Formatters: { bytes: (n) => `${n} B` } },
    setTimeout,
    clearTimeout,
  };
  const optionsTuningSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'options-tuning.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(optionsTuningSrc, sandbox);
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
        if (Array.isArray(payload.botTokens)) {
          const masked = payload.botTokens.map((t) => `${t.slice(0, 4)}...${t.slice(-4)}`);
          currentOpts = {
            ...currentOpts,
            botTokenCount: payload.botTokens.length,
            botTokensMasked: masked,
          };
        }
        return {
          tuning: payload.tuning,
          botTokenCount: currentOpts.botTokenCount,
          botTokensMasked: currentOpts.botTokensMasked,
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

test('config-store cifra botTokens em botTokensEnc com safeStorage e nao grava em claro', () => {
  withMockedElectron(true, ({ userData, store }) => {
    const file = path.join(userData, 'config.json');
    const tokens = ['111111:ABC_SECRET_ONE', '222222:DEF_SECRET_TWO'];
    store.saveConfig({ file, data: { apiId: '1', botTokens: tokens } });

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.botTokens, undefined, 'botTokens nao pode ser gravado em claro com safeStorage ativo');
    assert.equal(typeof raw.botTokensEnc, 'string');

    const loaded = store.loadConfig(file);
    assert.deepEqual(loaded.data.botTokens, tokens);
    assert.equal(loaded.data.botTokensEnc, undefined);
  });

  withMockedElectron(false, ({ userData, store }) => {
    const file = path.join(userData, 'config.json');
    const blob = Buffer.from('enc:["333:SECRET"]', 'utf8').toString('base64');
    fs.writeFileSync(file, JSON.stringify({ botTokensEnc: blob }));

    const loaded = store.loadConfig(file);
    assert.equal(loaded.data.botTokens, undefined);
    assert.equal(loaded.data.botTokensEnc, blob);

    store.saveConfig({ file, data: loaded.data });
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

test('OptionsView configura, mascara apos salvo e limpa tokens de bots aceleradores', async () => {
  const { OptionsView, view, elements, texts, savedPayloads, setOpts } = createOptionsViewHarness();

  assert.deepEqual(
    Array.from(OptionsView.parseBotTokens('111:AAA, 222:BBB\n111:AAA\n  333:CCC  ')),
    ['111:AAA', '222:BBB', '333:CCC'],
  );

  setOpts({
    transfersSimultaneas: 4,
    partSizeMib: 20,
    botTokenCount: 1,
    botTokensMasked: ['1111...9999'],
  });
  await view.load();
  assert.equal(texts.get('optBotTokensBadge'), '1 bot');
  assert.match(texts.get('optBotTokensStatus') || '', /1111\.\.\.9999/);
  assert.equal(elements.get('optBotTokens').value, '');

  elements.get('optBotTokens').value = '444444:TOKEN_ONE\n555555:TOKEN_TWO, 444444:TOKEN_ONE';
  elements.get('btnSaveBotTokens').click();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(Array.from(savedPayloads.at(-1).botTokens), ['444444:TOKEN_ONE', '555555:TOKEN_TWO']);
  assert.equal(elements.get('optBotTokens').value, '', 'campo limpa apos salvo para manter tokens mascarados');
  assert.equal(texts.get('optBotTokensBadge'), '2 bots');

  elements.get('btnClearBotTokens').click();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(Array.from(savedPayloads.at(-1).botTokens), []);
  assert.equal(texts.get('optBotTokensBadge'), '0 bots');
  assert.match(texts.get('optBotTokensStatus') || '', /Nenhum bot configurado/);
});

test('index.html contem campo acessivel para botTokens e nota sobre administradores do canal', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<label[^>]*for="optBotTokens"/);
  assert.match(html, /<textarea[^>]*id="optBotTokens"/);
  assert.match(html, /id="btnSaveBotTokens"/);
  assert.match(html, /id="btnClearBotTokens"/);
  assert.match(html, /administradores do canal privado/i);
});
