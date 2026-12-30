'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FLOOD_WAIT_MAX_MS,
  PART_RETRY_BASE_MS,
  PART_RETRY_MAX_MS,
  PART_RETRY_JITTER_MS,
  computeFloodWaitMs,
  computePartRetryBackoffMs,
  isTransientPartError,
} = require('../src/telegram/upload');

test('computeFloodWaitMs respeita err.seconds com piso de 1s e teto seguro', () => {
  assert.equal(computeFloodWaitMs(3), 3000);
  assert.equal(computeFloodWaitMs(12.2), 12200);
  assert.equal(computeFloodWaitMs(0), 5000);
  assert.equal(computeFloodWaitMs(undefined), 5000);
  assert.equal(computeFloodWaitMs(999), FLOOD_WAIT_MAX_MS);
  assert.equal(computeFloodWaitMs(0.2), 1000);
});

test('isTransientPartError reconhece 500: FILE_WRITE_FAILED e erros transitorios de rede', () => {
  assert.equal(isTransientPartError('500: FILE_WRITE_FAILED'), true);
  assert.equal(isTransientPartError('FILE_WRITE_FAILED'), true);
  assert.equal(isTransientPartError('ECONNRESET'), true);
  assert.equal(isTransientPartError('TIMEOUT'), true);
  assert.equal(isTransientPartError('AUTH_KEY_INVALID'), false);
});

test('computePartRetryBackoffMs aplica backoff exponencial com jitter e teto razoavel', () => {
  const zeroJitter = () => 0;
  assert.equal(computePartRetryBackoffMs(1, zeroJitter), PART_RETRY_BASE_MS);
  assert.equal(computePartRetryBackoffMs(2, zeroJitter), PART_RETRY_BASE_MS * 2);
  assert.equal(computePartRetryBackoffMs(3, zeroJitter), PART_RETRY_BASE_MS * 4);
  assert.equal(computePartRetryBackoffMs(10, zeroJitter), PART_RETRY_MAX_MS);

  const maxJitter = () => 1;
  assert.equal(computePartRetryBackoffMs(1, maxJitter), PART_RETRY_BASE_MS + PART_RETRY_JITTER_MS);
  assert.equal(computePartRetryBackoffMs(10, maxJitter), PART_RETRY_MAX_MS);
});
