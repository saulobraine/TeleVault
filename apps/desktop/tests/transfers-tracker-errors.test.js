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

test('TransferHistoryTracker não marca upload desaparecido sem confirmação em serverHistory como Concluída', () => {
  const { TransferHistoryTracker } = loadTrackerAndView();
  const tracker = new TransferHistoryTracker();

  tracker.track([
    {
      id: 'up-vanished-1',
      type: 'enviando',
      name: 'abortado.bin',
      path: '/abortado.bin',
      done: 512,
      total: 1024,
      started: 1000,
    },
  ], []);

  // Upload leaves active without appearing in serverHistory (e.g. failed/aborted before commit)
  tracker.track([], []);

  const history = tracker.mergedHistory([]);
  assert.equal(history.length, 0, 'upload nao confirmado em serverHistory nao pode virar Concluida');
  assert.equal(tracker.errorHistory().length, 0);
});

test('TransferHistoryTracker roteia falha registrada em serverHistory para errorHistory mesmo sem tick intermediario de erro', () => {
  const { TransferHistoryTracker } = loadTrackerAndView();
  const tracker = new TransferHistoryTracker();

  tracker.track([
    {
      id: 'up-fail-hist-1',
      type: 'enviando',
      name: 'falha-sem-tick.bin',
      path: '/falha-sem-tick.bin',
      done: 2048,
      total: 4096,
      started: 1500,
    },
  ], []);

  const serverHistory = [
    {
      id: 'up-fail-hist-1',
      type: 'erro',
      direction: 'upload',
      name: 'falha-sem-tick.bin',
      path: '/falha-sem-tick.bin',
      done: 2048,
      total: 4096,
      started: 1500,
      status: 'error',
      error: 'UPLOAD_FAILED_REMOTE',
    },
  ];
  tracker.track([], serverHistory);

  assert.equal(tracker.mergedHistory(serverHistory).length, 0, 'falha em serverHistory nao pode entrar em Concluidas');
  const errors = tracker.errorHistory();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'falha-sem-tick.bin');
  assert.equal(errors[0].error, 'UPLOAD_FAILED_REMOTE');
});

test('PUT falho no Engine/DriveServer seta tracker.error, registra em transferHistory e nunca vira Concluida', async (t) => {
  const os = require('node:os');
  const http = require('node:http');
  const { mkdtemp, rm } = require('node:fs/promises');
  const { Engine } = require('../src/engine');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tv-put-err-hist-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    onState: () => {},
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine.vaultConfigurar({ password: 'senha-teste' });
  await engine._startServer();
  engine.server.allowPartRetryPark = false;

  let completedCount = 0;
  const origComplete = engine.server.onTransferComplete;
  engine.server.onTransferComplete = (item) => {
    completedCount++;
    origComplete(item);
  };
  engine.server.storage = {
    async uploadFile() {
      throw Object.assign(new Error('STORAGE_UPLOAD_BOOM'), { code: 'EIO' });
    },
    async *readRange() {},
    async deleteMessages() {},
  };

  const body = Buffer.from('payload-que-vai-falhar');
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: engine.server.port,
      path: '/falha-upload.bin',
      method: 'PUT',
      headers: { Authorization: `Bearer ${engine.token}`, 'Content-Length': body.length },
    }, (r) => {
      r.resume();
      r.on('end', () => resolve({ status: r.statusCode }));
    });
    req.on('error', reject);
    req.end(body);
  });

  assert.ok(res.status >= 500, `esperava erro 5xx, recebeu ${res.status}`);
  assert.equal(completedCount, 0, 'upload falho nao pode chamar onTransferComplete');

  const st = engine.state();
  assert.equal(st.activity.length, 0);
  assert.equal(st.transferHistory.length, 1);
  assert.equal(st.transferHistory[0].status, 'error');
  assert.match(st.transferHistory[0].error, /STORAGE_UPLOAD_BOOM/);

  const { TransferHistoryTracker } = loadTrackerAndView();
  const uiTracker = new TransferHistoryTracker();
  uiTracker.track([], st.transferHistory);
  assert.equal(uiTracker.mergedHistory(st.transferHistory).length, 0);
  assert.equal(uiTracker.errorHistory().length, 1);
  assert.match(uiTracker.errorHistory()[0].error, /STORAGE_UPLOAD_BOOM/);
});
