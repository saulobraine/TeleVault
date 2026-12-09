'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_TUNING,
  VALID_PART_SIZES_KIB,
  TELEGRAM_MAX_PARTS,
  clampTransfers,
  clampLogicalPartMib,
  minPartSizeKibForLogicalPart,
  normalizePartSizeKib,
  resolveTuning,
} = require('../src/tuning');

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
  assert.equal(t.partSizeKib, 1024);
});

test('normalizePartSizeKib aceita até 2 MiB para arquivos grandes', () => {
  // 512 KiB era o teto e tornava impossível subir arquivos acima de ~2 GB:
  // o Telegram limita a 4000 partes, então 2.1 GB exige partes de 1 MiB.
  assert.deepEqual([...VALID_PART_SIZES_KIB], [64, 128, 256, 512, 1024, 2048]);
  assert.equal(normalizePartSizeKib(1024), 1024);
  assert.equal(normalizePartSizeKib(2048), 2048);
  assert.equal(normalizePartSizeKib(4096), 2048, 'acima do máximo, clampa em 2 MiB');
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

test('clampTransfers aceita 1..100 com default 4', () => {
  assert.equal(clampTransfers(undefined), 4);
  assert.equal(clampTransfers(null), 4);
  assert.equal(clampTransfers(''), 4);
  assert.equal(clampTransfers('abc'), 4);
  assert.equal(clampTransfers(0), 1);
  assert.equal(clampTransfers(-10), 1);
  assert.equal(clampTransfers(1), 1);
  assert.equal(clampTransfers(42), 42);
  assert.equal(clampTransfers(100), 100);
  assert.equal(clampTransfers(250), 100);
});

test('clampLogicalPartMib aceita 1..2048 MB e resolveTuning respeita teto de 4000 partes do Telegram', () => {
  assert.equal(clampLogicalPartMib(undefined), 20);
  assert.equal(clampLogicalPartMib(0), 20);
  assert.equal(clampLogicalPartMib(-5), 20);
  assert.equal(clampLogicalPartMib(1), 1);
  assert.equal(clampLogicalPartMib(512), 512);
  assert.equal(clampLogicalPartMib(2048), 2048);
  assert.equal(clampLogicalPartMib(4096), 2048);

  const minKibFor2048 = minPartSizeKibForLogicalPart(2048);
  assert.equal(minKibFor2048, 1024);
  assert.ok((2048 * 1024) / minKibFor2048 <= TELEGRAM_MAX_PARTS);

  const resolved = resolveTuning({ logicalPartMib: 2048, partSizeKib: 512, transfers: 100 });
  assert.equal(resolved.logicalPartMib, 2048);
  assert.equal(resolved.partSizeKib, 1024);
  assert.equal(resolved.transfers, 100);
  assert.ok((resolved.logicalPartMib * 1024) / resolved.partSizeKib <= TELEGRAM_MAX_PARTS);
});


test('DEFAULT_TUNING.log nunca é o console global', () => {
  assert.equal(typeof DEFAULT_TUNING.log, 'function');
  assert.notEqual(DEFAULT_TUNING.log, console.log);
  assert.doesNotThrow(() => DEFAULT_TUNING.log('sonda'));
});
