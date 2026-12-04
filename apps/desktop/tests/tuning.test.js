'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_TUNING, VALID_PART_SIZES_KIB, normalizePartSizeKib, resolveTuning } = require('../src/tuning');

test('resolveTuning devolve os padrões quando vazio/inválido', () => {
  assert.deepEqual(resolveTuning(undefined), DEFAULT_TUNING);
  assert.deepEqual(resolveTuning(null), DEFAULT_TUNING);
  assert.deepEqual(resolveTuning('lixo'), DEFAULT_TUNING);
});

test('resolveTuning aplica overrides e clampa', () => {
  const t = resolveTuning({ uploadLanes: 99, minIntervalMs: -5, decayFactor: 2, msgCacheTtlMs: 0, prewarmWorkers: 0, partSizeKib: 1024 });
  assert.equal(t.uploadLanes, 8);
  assert.equal(t.minIntervalMs, 0);
  assert.equal(t.decayFactor, 1);
  assert.equal(t.prewarmWorkers, 0);
  assert.equal(t.msgCacheTtlMs, 1000);
  assert.equal(t.partSizeKib, 512);
});

test('normalizePartSizeKib restringe partSizeKib aos divisores válidos de 512 KiB', () => {
  assert.deepEqual([...VALID_PART_SIZES_KIB], [64, 128, 256, 512]);
  assert.equal(normalizePartSizeKib(1024), 512);
  assert.equal(normalizePartSizeKib(512), 512);
  assert.equal(normalizePartSizeKib(384), 256);
  assert.equal(normalizePartSizeKib(256), 256);
  assert.equal(normalizePartSizeKib(192), 128);
  assert.equal(normalizePartSizeKib(128), 128);
  assert.equal(normalizePartSizeKib(64), 64);
  assert.equal(normalizePartSizeKib(16), 64);
  assert.equal(normalizePartSizeKib('invalido'), 512);
});

test('resolveTuning mantém invariantes do gate', () => {
  const t = resolveTuning({ minIntervalMs: 900, startIntervalMs: 100, floodIntervalMs: 50, maxIntervalMs: 10 });
  assert.ok(t.startIntervalMs >= t.minIntervalMs);
  assert.ok(t.floodIntervalMs >= t.minIntervalMs);
  assert.ok(t.maxIntervalMs >= t.floodIntervalMs);
});