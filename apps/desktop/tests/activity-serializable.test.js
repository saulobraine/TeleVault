'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/engine');

// O state() do engine vai ao renderer por IPC (structured clone). O objeto de `active` do
// DriveServer carrega um método `set` (função), que NÃO é clonável — enviá-lo cru derrubava
// o envio com "An object could not be cloned". _visibleActivity precisa projetar só dados.
test('_visibleActivity devolve atividade clonável (sem a função `set`)', () => {
  const track = {
    id: 'abc', type: 'enviando', name: 'x.bin', path: '/Pasta/Sub/x.bin', done: 4, total: 8, started: 1, speedBps: 3,
    set() {}, _sampleAt: 1, _changedAt: 1, warning: 123,
  };
  const fake = { server: { active: new Map([['abc', track]]) }, thumbnails: { atual: null } };

  const out = Engine.prototype._visibleActivity.call(fake);

  // _changedAt=1 (1970) + enviando ativo = stall real pela janela H6 (>3s): a flag entra.
  assert.deepEqual(out, [{ id: 'abc', type: 'enviando', name: 'x.bin', path: '/Pasta/Sub/x.bin', done: 4, total: 8, started: 1, speedBps: 3, stalled: true }]);
  assert.doesNotThrow(() => structuredClone(out));
});
