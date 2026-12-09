'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FALLBACK = 'Falha ao verificar atualizações.';

function loadUpdatesView() {
  const context = {
    console, Map, Set, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    document: {
      createElement: () => ({}),
      createElementNS: () => ({}),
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
  load('renderer/modules/updates-view.js');
  return { ui: context.TeleVaultUI, context };
}

test('shortMessage: erro com URL vira o fallback genérico (nunca exibe a URL)', () => {
  const { ui } = loadUpdatesView();
  assert.equal(ui.UpdatesView.shortMessage('Falha no download https://feed.exemplo.com/latest.yml retornou 404'), FALLBACK);
  assert.equal(ui.UpdatesView.shortMessage('request to http://127.0.0.1:9/update failed'), FALLBACK);
});

test('shortMessage: caminho absoluto Windows e UNC viram o fallback genérico', () => {
  const { ui } = loadUpdatesView();
  assert.equal(ui.UpdatesView.shortMessage('Não foi possível ler C:\\segredo\\chave.txt agora'), FALLBACK);
  assert.equal(ui.UpdatesView.shortMessage('falha em d:\\pastas\\arquivo.yml'), FALLBACK);
  assert.equal(ui.UpdatesView.shortMessage('erro em \\\\servidor\\share\\x.yml'), FALLBACK);
});

test('shortMessage: mensagem comum de rede continua visível verbatim', () => {
  const { ui } = loadUpdatesView();
  assert.equal(ui.UpdatesView.shortMessage('ERR_INTERNET_DISCONNECTED'), 'ERR_INTERNET_DISCONNECTED');
  assert.equal(ui.UpdatesView.shortMessage('Sem conexão com a internet.'), 'Sem conexão com a internet.');
  assert.equal(ui.UpdatesView.shortMessage('<b>falha</b>   temporal'), 'falha temporal');
});

test('catch do _fetchUpdateStatus descarta o err.message e usa a constante genérica', async () => {
  const { ui, context } = loadUpdatesView();
  vm.runInContext('globalThis.__throwCheck = async () => { throw new Error("boom https://segredo.exemplo/feed"); };', context);
  const view = Object.create(ui.UpdatesView.prototype);
  view._ipc = { raw: { checkForUpdates: context.__throwCheck } };
  const btn = { disabled: true };
  const status = await view._fetchUpdateStatus(btn);
  assert.equal(status.state, 'error');
  assert.equal(status.error, 'Erro de comunicação.');
  assert.equal(btn.disabled, false, 'botão reabilitado no finally');
});
