'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { describeTelegramError, extractTelegramErrorText } = require('../src/telegram/upload-helpers');

test('diagnóstico de erro extrai code/message aninhados sem registrar campos vazios', () => {
  const error = Object.assign(new Error('worker wrapper'), {
    cause: Object.assign(new Error('socket timed out'), { code: 'ETIMEDOUT', errorMessage: 'NETWORK_TIMEOUT' }),
  });
  assert.deepEqual(describeTelegramError(error), {
    code: 'ETIMEDOUT',
    errorMessage: 'NETWORK_TIMEOUT',
    message: 'worker wrapper',
  });
  assert.equal(extractTelegramErrorText(error), 'NETWORK_TIMEOUT');
});

test('diagnóstico tolera objetos sem propriedades conhecidas e ciclos', () => {
  const error = { name: 'UnknownFailure' };
  error.cause = error;
  assert.deepEqual(describeTelegramError(error), {
    code: '',
    errorMessage: '',
    message: 'UnknownFailure',
  });
});
