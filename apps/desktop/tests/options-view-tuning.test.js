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
  makeEl('optPartMib', '20', '1', '1999');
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
  makeEl('optPartSize', '512', '64', '512');
  makeEl('optMinInterval', '170', '0', '10000');
  makeEl('optStartInterval', '250', '0', '10000');
  makeEl('optMaxInterval', '1000', '0', '60000');
  makeEl('optFloodInterval', '250', '0', '60000');
  makeEl('optFloodMargin', '2500', '0', '60000');
  makeEl('optJitter', '100', '0', '5000');
  makeEl('optCooldown', '5000', '0', '120000');
  makeEl('optIncreaseFactor', '2', '1', '10');
  makeEl('optDecayFactor', '0.85', '0.5', '1');
  makeEl('optDecayEvery', '10', '1', '100');
  makeEl('optReadParallelism', '4', '1', '16');
  makeEl('optWriteParallelism', '4', '1', '16');
  makeEl('optMsgCacheTtl', '30', '1', '1440');
  makeEl('optPrewarmWorkers', '8', '0', '32');
  makeEl('optPrewarmMaxFiles', '200', '0', '2000');
  makeEl('optPrewarmMaxQueue', '400', '0', '4000');
  makeEl('optPrewarmBatch', '100', '1', '200');
  makeEl('optUploadLimitKib', '0', '0', '1048576');
  makeEl('optDownloadLimitKib', '0', '0', '1048576');
  makeEl('optRateLimitStatus', 'Ilimitado');
  makeEl('optUploadLimitBadge', 'Ilimitado');
  makeEl('optDownloadLimitBadge', 'Ilimitado');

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
    TeleVaultUI: sandbox.TeleVaultUI,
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

test('OptionsView limita parte lógica a 1999 MiB para reservar overhead de criptografia', async () => {
  const { view, elements, texts, savedPayloads, setOpts } = createOptionsHarness();

  setOpts({ transfersSimultaneas: 4, partSizeMib: 1024 });
  await view.load();
  assert.equal(elements.get('optPartMib').value, '1024');
  assert.match(texts.get('optPartMibValue') || '', /1024 MB/);
  assert.match(texts.get('optPartMibValue') || '', /1\.0 GB/);

  elements.get('optPartMib').value = '2048';
  elements.get('optPartMib').emit('change');
  assert.equal(elements.get('optPartMib').value, '1999');
  assert.match(texts.get('optPartMibValue') || '', /1999 MB/);
  assert.match(texts.get('optPartMibValue') || '', /1\.95 GB/);
  assert.equal(savedPayloads.at(-1).partSizeMib, 1999);

  elements.get('optPartMib').value = '1';
  elements.get('optPartMib').emit('change');
  assert.equal(texts.get('optPartMibValue'), '1 MB');
  assert.equal(savedPayloads.at(-1).partSizeMib, 1);
});

test('OptionsView normaliza tamanhos MTProto legados acima de 512 KiB ao reabrir Opcoes', async () => {
  const { view, elements, setOpts } = createOptionsHarness();

  setOpts({
    transfersSimultaneas: 4,
    partSizeMib: 20,
    tuning: { partSizeKib: 2048, uploadLanes: 4 },
  });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '512');
  assert.equal(elements.get('optLanes').value, '4');

  // Reopening Opcoes with omitted or partial tuning preserves the normalized 512 KiB value.
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20 });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '512');

  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: { uploadLanes: 3 } });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '512');
  assert.equal(elements.get('optLanes').value, '3');
});

test('campo MTProto normaliza valores legados e entrada manual para no máximo 512 KiB', async () => {
  const { view, elements, savedPayloads, setOpts, TeleVaultUI } = createOptionsHarness();
  assert.equal(TeleVaultUI.normalizeOptionsPartSizeKib(1024), 512);
  assert.equal(TeleVaultUI.normalizeOptionsPartSizeKib(2048), 512);
  assert.equal(TeleVaultUI.normalizeOptionsPartSizeKib(192), 128);

  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: { partSizeKib: 2048 } });
  await view.load();
  assert.equal(elements.get('optPartSize').value, '512', 'config legado é normalizado na abertura');

  elements.get('optPartSize').value = '2048';
  elements.get('optPartSize').emit('change');
  assert.equal(elements.get('optPartSize').value, '512', 'entrada manual inválida é normalizada antes de salvar');
  assert.equal(savedPayloads.at(-1).tuning.partSizeKib, 512);
});

test('index.html expoe slider logico 1-1999 MiB e transfers 1-100', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'index.html'),
    'utf8',
  );
  assert.match(html, /<input[^>]*id="optPartMib"[^>]*type="range"[^>]*min="1"[^>]*max="1999"/);
  assert.match(html, /<input[^>]*id="optTransfers"[^>]*min="1"[^>]*max="100"/);
  assert.match(html, /id="optTransfersFloodNotice"[^>]*role="alert"/);
});

test('defaults de prewarm no renderer espelham DEFAULT_TUNING (derivePrewarm de transfersSimultaneas=4)', () => {
  const { TeleVaultUI } = createOptionsHarness();
  const { DEFAULT_TUNING } = require('../src/tuning');
  const defsByKey = Object.fromEntries(TeleVaultUI.OPTIONS_TUNING_FIELDS.map((field) => [field.key, field.def]));
  assert.equal(defsByKey.prewarmWorkers, DEFAULT_TUNING.prewarmWorkers);
  assert.equal(defsByKey.prewarmMaxFiles, DEFAULT_TUNING.prewarmMaxFiles);
  assert.equal(defsByKey.prewarmMaxQueue, DEFAULT_TUNING.prewarmMaxQueue);
  assert.equal(defsByKey.prewarmWorkers, 8);
  assert.equal(defsByKey.prewarmMaxFiles, 200);
  assert.equal(defsByKey.prewarmMaxQueue, 400);
});

test('perfis de calibragem declaram workers de prewarm dentro do clamp derivado (conservador 2, agressivo 8)', () => {
  const { TeleVaultUI } = createOptionsHarness();
  assert.equal(TeleVaultUI.OPTIONS_PROFILES.conservador.prewarmWorkers, 2, 'menor worker não-zero que o main aceita sem clamp silencioso');
  assert.equal(TeleVaultUI.OPTIONS_PROFILES.agressivo.prewarmWorkers, 8, 'agressivo ancora no padrão derivado, como fazia com o antigo default 3');
});

test('index.html expoe prewarm alinhado ao teto derivado: workers 0-32 valor 8, arquivos 200 e fila 400', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<input[^>]*id="optPrewarmWorkers"[^>]*min="0"[^>]*max="32"[^>]*value="8"/);
  assert.match(html, /<input[^>]*id="optPrewarmMaxFiles"[^>]*min="0"[^>]*max="800"[^>]*value="200"/);
  assert.match(html, /<input[^>]*id="optPrewarmMaxQueue"[^>]*min="0"[^>]*max="1600"[^>]*value="400"/);
});

test('paridade dos espelhos de tuning: todo campo do main existe no renderer e no index.html com def, valor e faixa iguais', () => {
  const { TeleVaultUI } = createOptionsHarness();
  const { DEFAULT_TUNING, derivePrewarm } = require('../src/tuning');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const fields = TeleVaultUI.OPTIONS_TUNING_FIELDS;

  // Transfers e parte lógica têm controles próprios; log não é serializável. O resto é paridade 1:1.
  const mainKeys = Object.keys(DEFAULT_TUNING)
    .filter((key) => !['transfers', 'logicalPartMib', 'log'].includes(key))
    .sort();
  assert.equal(Array.from(fields, (field) => field.key).sort().join(','), mainKeys.join(','), 'renderer deve espelhar exatamente os campos serializáveis do main');

  // Faixas HTML efetivas (já com scale). Espelham os clamps de resolveTuning em src/tuning.ts;
  // arquivos/fila de prewarm são limitados ao teto derivado, não ao clamp bruto de 5000/10000.
  assert.deepEqual(derivePrewarm(100), { workers: 32, maxFiles: 800, maxQueue: 1600 });
  const expectedRanges = {
    uploadLanes: [1, 8],
    logicalPartConcurrency: [1, 16],
        partSizeKib: [64, 512],
    minIntervalMs: [0, 10000],
    startIntervalMs: [0, 10000],
    maxIntervalMs: [0, 60000],
    floodIntervalMs: [0, 60000],
    floodMarginMs: [0, 60000],
    jitterMs: [0, 5000],
    cooldownMs: [0, 120000],
    increaseFactor: [1, 10],
    decayFactor: [0, 1],
    decayEvery: [1, 100],
    // HTML trabalha em segundos (scale 1000): 5..300 s espelham o clamp 5000..300000 ms do main.
    partSendTimeoutMs: [5000, 300000],
    readParallelism: [1, 16],
    writeParallelism: [1, 16],
    // HTML trabalha em minutos (scale 60000): aceita 1..1440 min, o main aceita 1000..Infinity ms.
    msgCacheTtlMs: [60000, 86400000],
    prewarmWorkers: [0, 32],
    prewarmMaxFiles: [0, 800],
    prewarmMaxQueue: [0, 1600],
    prewarmBatch: [1, 200],
    uploadLimitKibPerSec: [0, 1048576],
    downloadLimitKibPerSec: [0, 1048576],
  };

  for (const field of fields) {
    const scale = field.scale || 1;
    assert.equal(field.def * scale, DEFAULT_TUNING[field.key], `def de ${field.key} diverge de DEFAULT_TUNING`);
    const inputMatch = html.match(new RegExp(`<input[^>]*id="${field.id}"[^>]*>`));
    assert.ok(inputMatch, `index.html sem input ${field.id} para ${field.key}`);
    const attr = (name) => Number((inputMatch[0].match(new RegExp(`${name}="([^"]*)"`)) || [])[1]);
    assert.equal(attr('value') * scale, DEFAULT_TUNING[field.key], `value do index.html diverge para ${field.key}`);
    assert.deepEqual([attr('min') * scale, attr('max') * scale], expectedRanges[field.key], `min/max do index.html divergem para ${field.key}`);
  }

  // Badges "Sugerido" são o quarto espelho: valor puro espelha o def; sufixo (conservador) espelha o perfil.
  for (const field of fields) {
    const inputAt = html.indexOf(`id="${field.id}"`);
    const rowStart = html.lastIndexOf('<div class="calib-row">', inputAt);
    const badge = html.slice(rowStart, inputAt).match(/Sugerido:\s*([0-9.]+)(\s*\(conservador\))?\s*<\/span>/);
    if (!badge) continue;
    const expected = badge[2] ? TeleVaultUI.OPTIONS_PROFILES.conservador[field.key] : field.def;
    assert.equal(Number(badge[1]), expected, `badge Sugerido de ${field.key} diverge (${badge[0]})`);
  }

  for (const field of fields) {
    const inputMatch = html.match(new RegExp(`<input[^>]*id="${field.id}"[^>]*>`));
    const inputStep = Math.abs(Number((inputMatch[0].match(/step="([^"]*)"/) || [])[1]));
    const buttonSteps = [...html.matchAll(new RegExp(`data-step="([0-9.\\-]+)"[^>]*data-target="${field.id}"`, 'g'))].map((m) => Math.abs(Number(m[1])));
    assert.ok(buttonSteps.length > 0, `stepper de ${field.key} sem botões`);
    assert.ok(buttonSteps.every((step) => step === inputStep), `data-step dos botões de ${field.key} diverge do step do input`);
  }
});

test('OptionsView.clampTransfers espelha clampTransfers do main (trunca, 0 vira 1, vazio vira 4)', () => {
  const { OptionsView } = createOptionsHarness();
  const { clampTransfers } = require('../src/tuning');
  for (const value of [undefined, null, '', 0, -3, 4.6, 10.4, 42, 250, 'abc']) {
    assert.equal(OptionsView.clampTransfers(value), clampTransfers(value), `clampTransfers divergiu para ${String(value)}`);
  }
});

test('input de tuning vazio volta ao padrão em vez de enviar 0 (workers vazio não pode desligar o prewarm)', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: {} });
  await view.load();

  elements.get('optPrewarmWorkers').value = '';
  elements.get('optMsgCacheTtl').value = '';
  elements.get('optIncreaseFactor').value = '';
  elements.get('optLanes').emit('change');

  const tuning = savedPayloads.at(-1).tuning;
  assert.equal(tuning.prewarmWorkers, 8, 'workers vazio deve voltar ao padrão 8, não desligar');
  assert.equal(tuning.msgCacheTtlMs, 1800000, 'validade vazia deve voltar ao padrão');
  assert.equal(tuning.increaseFactor, 1.5, 'fator de recuo vazio deve voltar ao padrão');
});

test('reset de grupo e perfil padrão gravam os defaults do main; perfil conservador grava overrides e completa o resto com defaults', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: {} });
  await view.load();

  view._resetTuningGroup('cadencia');
  assert.equal(elements.get('optIncreaseFactor').value, '1.5');
  assert.equal(elements.get('optDecayFactor').value, '0.9');
  assert.equal(elements.get('optDecayEvery').value, '24');
  assert.equal(savedPayloads.at(-1).tuning.increaseFactor, 1.5);
  assert.equal(savedPayloads.at(-1).tuning.decayFactor, 0.9);
  assert.equal(savedPayloads.at(-1).tuning.decayEvery, 24);

  view._applyProfile('conservador');
  const tuning = savedPayloads.at(-1).tuning;
  assert.equal(tuning.uploadLanes, 1);
  assert.equal(tuning.minIntervalMs, 600);
  assert.equal(tuning.prewarmWorkers, 2);
  assert.equal(tuning.prewarmBatch, 25);
  assert.equal(tuning.writeParallelism, 4, 'campo sem override no perfil usa o default espelhado');
  assert.equal(tuning.increaseFactor, 1.5, 'campo sem override no perfil usa o default do main');
});

test('derivePrewarmFields do renderer espelha derivePrewarm do main para todo transfers', () => {
  const { TeleVaultUI } = createOptionsHarness();
  const { derivePrewarm } = require('../src/tuning');
  for (const transfers of [0, 1, 4, 10, 16, 20, 100, undefined]) {
    const derived = derivePrewarm(transfers);
    const fields = { ...TeleVaultUI.derivePrewarmFields(transfers) };
    assert.deepEqual(fields, {
      prewarmWorkers: derived.workers,
      prewarmMaxFiles: derived.maxFiles,
      prewarmMaxQueue: derived.maxQueue,
    }, `derive diverge para transfers=${String(transfers)}`);
  }
});

test('reset do grupo prewarm e perfil padrão gravam o trio derivado do transfers atual, não o default de transfers=4', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({ transfersSimultaneas: 10, partSizeMib: 20, tuning: {} });
  await view.load();
  elements.get('optTransfers').value = '10';

  view._resetTuningGroup('prewarm');
  const resetTuning = savedPayloads.at(-1).tuning;
  assert.equal(resetTuning.prewarmWorkers, 20, 'reset deve derivar workers de transfers=10');
  assert.equal(resetTuning.prewarmMaxFiles, 500, 'reset deve derivar arquivos de transfers=10');
  assert.equal(resetTuning.prewarmMaxQueue, 1000, 'reset deve derivar fila de transfers=10');
  assert.equal(resetTuning.prewarmBatch, 100);

  view._applyProfile('padrao');
  const padrao = savedPayloads.at(-1).tuning;
  assert.equal(padrao.prewarmWorkers, 20, 'perfil padrão deve derivar workers do transfers atual');
  assert.equal(padrao.prewarmMaxFiles, 500);
  assert.equal(padrao.prewarmMaxQueue, 1000);

  view._applyProfile('conservador');
  const conservador = savedPayloads.at(-1).tuning;
  assert.equal(conservador.prewarmWorkers, 2, 'override do perfil continua valendo');
  assert.equal(conservador.prewarmMaxFiles, 500, 'arquivos sem override derivam do transfers');
  assert.equal(conservador.prewarmMaxQueue, 1000);
});

test('perfil de calibragem preserva o tamanho MTProto permitido já escolhido', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: {} });
  await view.load();

  elements.get('optPartSize').value = '512';
  view._applyProfile('agressivo');

  assert.equal(elements.get('optPartSize').value, '512', 'perfil não pode apagar partSizeKib escolhido');
  assert.equal(savedPayloads.at(-1).tuning.partSizeKib, 512);
});

test('valor digitado fora da faixa do input é clampado pela faixa do espelho antes de salvar', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({ transfersSimultaneas: 4, partSizeMib: 20, tuning: {} });
  await view.load();

  elements.get('optMsgCacheTtl').value = '0';
  elements.get('optCooldown').value = '9999999';
  elements.get('optLanes').emit('change');

  const tuning = savedPayloads.at(-1).tuning;
  assert.equal(tuning.msgCacheTtlMs, 60000, 'digitar 0 na validade volta ao mínimo do input (1 min)');
  assert.equal(tuning.cooldownMs, 120000, 'digitar acima do máximo volta ao máximo do input');
});

test('controles de limitacao de taxa (uploadLimitKibPerSec e downloadLimitKibPerSec) atualizam feedback visual e persistem via IPC', async () => {
  const { view, elements, savedPayloads, setOpts } = createOptionsHarness();
  setOpts({
    transfersSimultaneas: 4,
    partSizeMib: 20,
    uploadLimitKibPerSec: 512,
    downloadLimitKibPerSec: 0,
    tuning: { uploadLimitKibPerSec: 512, downloadLimitKibPerSec: 0 },
  });
  await view.load();

  assert.equal(elements.get('optUploadLimitKib').value, '512');
  assert.equal(elements.get('optDownloadLimitKib').value, '0');
  assert.equal(elements.get('optUploadLimitBadge').textContent, 'Ativo: 512 KiB/s');
  assert.equal(elements.get('optUploadLimitBadge').classList.contains('active'), true);
  assert.equal(elements.get('optDownloadLimitBadge').textContent, 'Ilimitado');
  assert.equal(elements.get('optDownloadLimitBadge').classList.contains('active'), false);
  assert.equal(elements.get('optRateLimitStatus').textContent, 'Ativo: ↑ 512 KiB/s');
  assert.equal(elements.get('optRateLimitStatus').classList.contains('active'), true);

  elements.get('optDownloadLimitKib').value = '1024';
  elements.get('optDownloadLimitKib').emit('change');

  assert.equal(elements.get('optDownloadLimitBadge').textContent, 'Ativo: 1024 KiB/s (1 MiB/s)');
  assert.equal(elements.get('optRateLimitStatus').textContent, 'Ativo: ↑ 512 KiB/s · ↓ 1024 KiB/s');
  assert.equal(savedPayloads.at(-1).uploadLimitKibPerSec, 512);
  assert.equal(savedPayloads.at(-1).downloadLimitKibPerSec, 1024);
  assert.equal(savedPayloads.at(-1).tuning.uploadLimitKibPerSec, 512);
  assert.equal(savedPayloads.at(-1).tuning.downloadLimitKibPerSec, 1024);
});
