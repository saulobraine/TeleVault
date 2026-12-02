'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/engine');

// O state() do engine vai ao renderer por IPC (structured clone). O objeto de `active` do
// DriveServer carrega um método `set` (função), que NÃO é clonável — enviá-lo cru derrubava
// o envio com "An object could not be cloned". _atividadeVisivel precisa projetar só dados.
test('_atividadeVisivel devolve atividade clonável (sem a função `set`)', () => {
  const track = {
    id: 'abc', type: 'enviando', name: 'x.bin', path: '/Pasta/Sub/x.bin', done: 4, total: 8, started: 1, speedBps: 3,
    set() {}, _amostraEm: 1, _mudouEm: 1, aviso: 123,
  };
  const fake = { server: { active: new Map([['abc', track]]) }, miniaturas: { atual: null } };

  const out = Engine.prototype._atividadeVisivel.call(fake);

  assert.deepEqual(out, [{ id: 'abc', type: 'enviando', name: 'x.bin', path: '/Pasta/Sub/x.bin', done: 4, total: 8, started: 1, speedBps: 3 }]);
  assert.doesNotThrow(() => structuredClone(out));
});
