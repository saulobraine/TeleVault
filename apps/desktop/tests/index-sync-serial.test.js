'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/engine/engine-facade');

function engineWithSerialQueue() {
  const engine = Object.create(Engine.prototype);
  engine._fila = Promise.resolve();
  return engine;
}

test('Engine._serial serializa operacoes concorrentes em FIFO', async () => {
  const engine = engineWithSerialQueue();
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = engine._serial(async () => {
    events.push('first:start');
    await firstGate;
    events.push('first:end');
    return 'first';
  });
  const second = engine._serial(async () => {
    events.push('second:start');
    events.push('second:end');
    return 'second';
  });

  await Promise.resolve();
  assert.deepEqual(events, ['first:start']);
  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('Engine._serial mantém a fila operacional depois de uma rejeição', async () => {
  const engine = engineWithSerialQueue();
  const failure = engine._serial(async () => { throw new Error('expected failure'); });
  const following = engine._serial(async () => 'recovered');

  await assert.rejects(failure, /expected failure/);
  assert.equal(await following, 'recovered');
});
