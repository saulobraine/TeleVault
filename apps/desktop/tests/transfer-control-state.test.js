'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

test('projectVisibleActivity preserva os estados de pausa para atualizar a linha da transferência', () => {
  const active = new Map([['transfer-1', {
    id: 'transfer-1',
    type: 'enviando',
    name: 'arquivo.zip',
    path: '/arquivo.zip',
    paused: true,
    manualPaused: false,
    connectivityPaused: true,
  }]]);

  const [item] = projectVisibleActivity({ active }, null);

  assert.equal(item.paused, true);
  assert.equal(item.manualPaused, false);
  assert.equal(item.connectivityPaused, true);
});
