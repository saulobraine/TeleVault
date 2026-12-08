'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadTrackerAndView() {
  const trackerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-tracker.js'), 'utf8');
  const sandbox = {
    TeleVaultUI: {
      Formatters: { bytes: (n) => `${n} B`, speed: (n) => `${n} B/s`, eta: () => '1s' },
      Icons: { play: () => '', pause: () => '', stop: () => '', upload: () => '', download: () => '', folder: () => '', file: () => '' },
    },
  };
  vm.runInNewContext(trackerSrc, sandbox);
  return sandbox.TeleVaultUI;
}

test('TransferHistoryTracker mantém mais de 50 transferências concluídas no histórico da sessão', () => {
  const { TransferHistoryTracker } = loadTrackerAndView();
  const tracker = new TransferHistoryTracker();
  const serverHistory = Array.from({ length: 75 }, (_, i) => ({
    id: `transfer-${i + 1}`,
    type: 'concluído',
    name: `arquivo-${i + 1}.bin`,
    path: `/arquivo-${i + 1}.bin`,
    total: i + 1,
  }));

  const history = tracker.mergedHistory(serverHistory);

  assert.equal(history.length, 75);
  assert.equal(history[0].id, 'transfer-1');
  assert.equal(history[74].id, 'transfer-75');
});

test('TransferHistoryTracker envia item com error para errorHistory e nunca para Concluidas (doneFlag: true)', () => {
  const { TransferHistoryTracker } = loadTrackerAndView();
  const tracker = new TransferHistoryTracker();

  tracker.track([
    {
      id: 'up-err-1',
      type: 'enviando',
      name: 'falha.zip',
      path: '/falha.zip',
      done: 512,
      total: 1024,
      started: 1000,
      error: 'FLOOD_WAIT_30',
    },
    {
      id: 'up-ok-1',
      type: 'enviando',
      name: 'sucesso.zip',
      path: '/sucesso.zip',
      done: 1024,
      total: 1024,
      started: 1000,
    },
  ]);

  // Both leave active on next tick
  tracker.track([]);

  const history = tracker.mergedHistory([]);
  assert.equal(history.length, 1, 'apenas transferencia sem erro deve ir para Concluidas');
  assert.equal(history[0].name, 'sucesso.zip');
  assert.equal(history[0].doneFlag, true);

  assert.equal(typeof tracker.errorHistory, 'function');
  const errors = tracker.errorHistory();
  assert.equal(errors.length, 1, 'transferencia com error deve ir para Erros');
  assert.equal(errors[0].name, 'falha.zip');
  assert.equal(errors[0].error, 'FLOOD_WAIT_30');
  assert.equal(Boolean(errors[0].doneFlag), false);
});

test('TransferHistoryTracker detecta part.status === error mesmo sem item.error e move para Erros', () => {
  const { TransferHistoryTracker } = loadTrackerAndView();
  const tracker = new TransferHistoryTracker();

  tracker.track([
    {
      id: 'up-part-err',
      type: 'enviando',
      name: 'parte-ruim.bin',
      path: '/parte-ruim.bin',
      done: 0,
      total: 2048,
      started: 2000,
      partsState: [
        { partIndex: 0, totalParts: 2, plainSize: 1024, doneBytes: 1024, status: 'done' },
        { partIndex: 1, totalParts: 2, plainSize: 1024, doneBytes: 0, status: 'error', error: 'SOCKET_TIMEOUT' },
      ],
    },
  ]);

  tracker.track([]);

  const history = tracker.mergedHistory([]);
  assert.equal(history.length, 0, 'parte com erro nao pode virar Concluida');
  const errors = tracker.errorHistory();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'parte-ruim.bin');
  assert.equal(errors[0].partsState[1].status, 'error');
});

test('TelemetryCollector.projectVisibleActivity propaga a.error quando presente', () => {
  const { projectVisibleActivity } = require('../src/engine/telemetry-collector');
  const active = new Map();
  active.set('1', {
    id: '1',
    type: 'enviando',
    name: 'video.mp4',
    path: '/video.mp4',
    done: 100,
    total: 1000,
    started: 123,
    speedBps: 0,
    error: 'UPLOAD_FAILED',
  });
  const items = projectVisibleActivity({ active }, null);
  assert.equal(items.length, 1);
  assert.equal(items[0].error, 'UPLOAD_FAILED');
});
