'use strict';
// Unit regression for ProgressHeartbeat with injected clock/emitter:
// - emits only after a silent window and never duplicates real frames;
// - advances the window only when emit actually wrote (returns true);
// - a closed gate suppresses emission without consuming the silent window.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ProgressHeartbeat,
  PROGRESS_HEARTBEAT_MS_DEFAULT,
  resolveProgressHeartbeatMs,
} = require('../src/webdav/progress-heartbeat');

test('ProgressHeartbeat só emite quando nenhum frame real saiu na janela', () => {
  let now = 1_000;
  const emitted = [];
  const heartbeat = new ProgressHeartbeat({
    intervalMs: 15_000,
    now: () => now,
    emit: (detail) => {
      emitted.push({ detail, at: now });
      return true;
    },
  });
  heartbeat.start('uploading');
  try {
    heartbeat.markFrame();
    now = 15_999;
    heartbeat._tick();
    assert.deepEqual(emitted, []);
    now = 16_000;
    heartbeat._tick();
    assert.deepEqual(emitted, [{ detail: 'uploading', at: 16_000 }]);
    heartbeat._tick();
    assert.equal(emitted.length, 1, 'não pode duplicar frame na mesma janela');
    heartbeat.setDetail('retry-park');
    heartbeat.markFrame();
    now = 30_999;
    heartbeat._tick();
    assert.equal(emitted.length, 1, 'frame real renova a janela');
    now = 31_000;
    heartbeat._tick();
    assert.deepEqual(emitted[1], { detail: 'retry-park', at: 31_000 });
  } finally {
    heartbeat.stop();
  }
});

test('ProgressHeartbeat só avança a janela quando emit escreveu de fato', () => {
  let now = 0;
  let attempts = 0;
  const heartbeat = new ProgressHeartbeat({
    intervalMs: 100,
    now: () => now,
    emit: () => {
      attempts += 1;
      return attempts > 1;
    },
  });
  heartbeat.start('uploading');
  try {
    now = 100;
    heartbeat._tick();
    assert.equal(attempts, 1, 'primeira tentativa falhou ao escrever');
    now = 101;
    heartbeat._tick();
    assert.equal(attempts, 2, 'deve tentar de novo sem esperar nova janela inteira');
    now = 150;
    heartbeat._tick();
    assert.equal(attempts, 2, 'escrita bem-sucedida em 101 inicia a janela de 100ms');
    now = 201;
    heartbeat._tick();
    assert.equal(attempts, 3);
  } finally {
    heartbeat.stop();
  }
});

test('ProgressHeartbeat suprime emissão quando gate fechado sem consumir a janela', () => {
  let now = 0;
  const emitted = [];
  const heartbeat = new ProgressHeartbeat({
    intervalMs: 100,
    now: () => now,
    emit: (detail) => {
      emitted.push({ detail, at: now });
      return true;
    },
  });
  heartbeat.start('receiving');
  try {
    heartbeat.setAllowed(false);
    now = 150;
    heartbeat._tick();
    now = 250;
    heartbeat._tick();
    assert.deepEqual(emitted, [], 'gate fechado nunca emite');
    heartbeat.setDetail('uploading');
    heartbeat.setAllowed(true);
    now = 251;
    heartbeat._tick();
    assert.deepEqual(emitted, [{ detail: 'uploading', at: 251 }], 'reabrir o gate não perde a janela vencida');
    heartbeat.setAllowed(false);
    now = 1_000;
    heartbeat._tick();
    assert.equal(emitted.length, 1);
  } finally {
    heartbeat.stop();
  }
});

test('ProgressHeartbeat cobre detalhe dos estágios iniciais waiting-crypto e preparing', () => {
  let now = 0;
  const emitted = [];
  const heartbeat = new ProgressHeartbeat({
    intervalMs: 100,
    now: () => now,
    emit: (detail) => {
      emitted.push({ detail, at: now });
      return true;
    },
  });
  heartbeat.start('waiting-crypto');
  try {
    now = 100;
    heartbeat._tick();
    now = 200;
    heartbeat._tick();
    heartbeat.setDetail('preparing');
    now = 300;
    heartbeat._tick();
    assert.deepEqual(emitted, [
      { detail: 'waiting-crypto', at: 100 },
      { detail: 'waiting-crypto', at: 200 },
      { detail: 'preparing', at: 300 },
    ]);
  } finally {
    heartbeat.stop();
  }
});

test('resolveProgressHeartbeatMs usa 15000 para valores inválidos e arredonda para baixo', () => {
  assert.equal(PROGRESS_HEARTBEAT_MS_DEFAULT, 15_000);
  assert.equal(resolveProgressHeartbeatMs(undefined), 15_000);
  assert.equal(resolveProgressHeartbeatMs(0), 15_000);
  assert.equal(resolveProgressHeartbeatMs(-5), 15_000);
  assert.equal(resolveProgressHeartbeatMs('abc'), 15_000);
  assert.equal(resolveProgressHeartbeatMs(0.5), 15_000);
  assert.equal(resolveProgressHeartbeatMs(41.9), 41);
});
