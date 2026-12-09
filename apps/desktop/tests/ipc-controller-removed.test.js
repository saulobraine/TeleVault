'use strict';
// Guard for F5: the reflective legacy IPC controller stays deleted.

const test = require('node:test');
const assert = require('node:assert/strict');

test('ipc-controller reflexivo foi removido: o módulo não existe mais', () => {
  assert.throws(() => require('../src/main/ipc-controller'), /Cannot find module/);
});
