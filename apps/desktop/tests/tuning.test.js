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
  derivePrewarm,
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
  assert.equal(t.partSizeKib, 512);
});

test('normalizePartSizeKib respeita o teto MTProto de 512 KiB', () => {
  // Telegram accepts at most 512 KiB per MTProto sub-part.

  assert.deepEqual([...VALID_PART_SIZES_KIB], [64, 128, 256, 512]);
  assert.equal(normalizePartSizeKib(1024), 512);
  assert.equal(normalizePartSizeKib(2048), 512);
  assert.equal(normalizePartSizeKib(4096), 512, 'acima do máximo, clampa em 512 KiB');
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

test('clampLogicalPartMib aceita 1..1999 MiB e resolveTuning respeita teto de 4000 partes do Telegram', () => {
  assert.equal(clampLogicalPartMib(undefined), 20);
  assert.equal(clampLogicalPartMib(0), 20);
  assert.equal(clampLogicalPartMib(-5), 20);
  assert.equal(clampLogicalPartMib(1), 1);
  assert.equal(clampLogicalPartMib(512), 512);
  assert.equal(clampLogicalPartMib(2048), 1999);
  assert.equal(clampLogicalPartMib(4096), 1999);

  const minKibFor1999 = minPartSizeKibForLogicalPart(1999);
  assert.equal(minKibFor1999, 512);
  assert.ok((1999 * 1024) / minKibFor1999 <= TELEGRAM_MAX_PARTS);

  const resolved = resolveTuning({ logicalPartMib: 2048, partSizeKib: 512, transfers: 100 });
  assert.equal(resolved.logicalPartMib, 1999);
  assert.equal(resolved.partSizeKib, 512);
  assert.equal(resolved.transfers, 100);
  assert.ok((resolved.logicalPartMib * 1024) / resolved.partSizeKib <= TELEGRAM_MAX_PARTS);
});


test('DEFAULT_TUNING.log nunca é o console global', () => {
  assert.equal(typeof DEFAULT_TUNING.log, 'function');
  assert.notEqual(DEFAULT_TUNING.log, console.log);
  assert.doesNotThrow(() => DEFAULT_TUNING.log('sonda'));
});


test('derivePrewarm deriva workers, arquivos e fila de transfersSimultaneas (2x transfers, teto de 32 workers)', () => {
  assert.deepEqual(derivePrewarm(4), { workers: 8, maxFiles: 200, maxQueue: 400 });
  assert.deepEqual(derivePrewarm(1), { workers: 2, maxFiles: 50, maxQueue: 100 });
  assert.deepEqual(derivePrewarm(10), { workers: 20, maxFiles: 500, maxQueue: 1000 });
  assert.deepEqual(derivePrewarm(16), { workers: 32, maxFiles: 800, maxQueue: 1600 });
  assert.deepEqual(derivePrewarm(100), { workers: 32, maxFiles: 800, maxQueue: 1600 }, 'acima de 16 transfers, workers saturam no teto');
  assert.deepEqual(derivePrewarm(undefined), { workers: 8, maxFiles: 200, maxQueue: 400 }, 'sem transfers, usa o padrão 4');
});

test('resolveTuning sem prewarm explícito segue transfersSimultaneas e DEFAULT_TUNING espelha derivePrewarm(4)', () => {
  assert.equal(DEFAULT_TUNING.prewarmWorkers, 8);
  assert.equal(DEFAULT_TUNING.prewarmMaxFiles, 200);
  assert.equal(DEFAULT_TUNING.prewarmMaxQueue, 400);

  const padrao = resolveTuning({ transfers: 4 });
  assert.equal(padrao.prewarmWorkers, 8);
  assert.equal(padrao.prewarmMaxFiles, 200);
  assert.equal(padrao.prewarmMaxQueue, 400);

  const dez = resolveTuning({ transfers: 10 });
  assert.equal(dez.prewarmWorkers, 20);
  assert.equal(dez.prewarmMaxFiles, 500);
  assert.equal(dez.prewarmMaxQueue, 1000);

  const uma = resolveTuning({ transfers: 1 });
  assert.equal(uma.prewarmWorkers, 2);
  assert.equal(uma.prewarmMaxFiles, 50);
  assert.equal(uma.prewarmMaxQueue, 100);
});

test('resolveTuning limita prewarm legado 300/600/3 ao teto derivado de transfers=4 sem saturar disco e rede', () => {
  const legado = resolveTuning({ transfers: 4, prewarmWorkers: 3, prewarmMaxFiles: 300, prewarmMaxQueue: 600 });
  assert.equal(legado.prewarmMaxFiles, 200, 'arquivos por listagem não passam do teto derivado');
  assert.equal(legado.prewarmMaxQueue, 400, 'fila não passa do teto derivado');
  assert.equal(legado.prewarmWorkers, 3, 'workers explícitos abaixo do teto são honrados');

  const exagerado = resolveTuning({ transfers: 2, prewarmWorkers: 99, prewarmMaxFiles: 5000, prewarmMaxQueue: 10000 });
  assert.equal(exagerado.prewarmWorkers, 32, 'workers explícitos clampam em 32');
  assert.equal(exagerado.prewarmMaxFiles, 100, 'transfers=2 deriva no máximo 100 arquivos');
  assert.equal(exagerado.prewarmMaxQueue, 200, 'transfers=2 deriva no máximo 200 na fila');
});

test('resolveTuning mantém prewarmWorkers 0 desligado mesmo com transfers alto', () => {
  const t = resolveTuning({ transfers: 16, prewarmWorkers: 0 });
  assert.equal(t.prewarmWorkers, 0);
});

test('DEFAULT_TUNING.log não é console.log (GUI empacotada sem console anexado derruba o processo com EPIPE)', () => {
  assert.notEqual(DEFAULT_TUNING.log, console.log);
  assert.doesNotThrow(() => DEFAULT_TUNING.log('sonda'));
  assert.doesNotThrow(() => resolveTuning(undefined).log('sonda'));
  assert.doesNotThrow(() => resolveTuning({}).log('sonda'));
});

test('resolveTuning trata campo null ou vazio como ausente (volta ao padrão em vez de clampar no mínimo)', () => {
  const t = resolveTuning({ uploadLanes: null, minIntervalMs: null, msgCacheTtlMs: null, increaseFactor: null, decayFactor: '', prewarmWorkers: null, prewarmMaxFiles: null, prewarmBatch: null });
  assert.equal(t.uploadLanes, 2, 'uploadLanes null deve voltar ao padrão, não ao mínimo 1');
  assert.equal(t.minIntervalMs, 170, 'minIntervalMs null deve voltar ao padrão, não a 0');
  assert.equal(t.msgCacheTtlMs, 1800000, 'msgCacheTtlMs null deve voltar ao padrão, não ao mínimo 1000');
  assert.equal(t.increaseFactor, 1.5, 'increaseFactor null deve voltar ao padrão');
  assert.equal(t.decayFactor, 0.9, 'decayFactor vazio deve voltar ao padrão');
  assert.equal(t.prewarmWorkers, 8, 'prewarmWorkers null deve voltar ao derivado, não ao mínimo 2');
  assert.equal(t.prewarmMaxFiles, 200, 'prewarmMaxFiles null deve voltar ao derivado, não a 0');
  assert.equal(t.prewarmBatch, 100, 'prewarmBatch null deve voltar ao padrão, não ao mínimo 1');
});


test('logicalPartConcurrency ? independente de transfers e uploadLanes e fica entre 1 e 16', () => {
  assert.equal(DEFAULT_TUNING.logicalPartConcurrency, 1);
  assert.equal(resolveTuning({ transfers: 12, uploadLanes: 8 }).logicalPartConcurrency, 1);
  assert.equal(resolveTuning({ logicalPartConcurrency: 4, transfers: 12, uploadLanes: 8 }).logicalPartConcurrency, 4);
  assert.equal(resolveTuning({ logicalPartConcurrency: 0 }).logicalPartConcurrency, 1);
  assert.equal(resolveTuning({ logicalPartConcurrency: 99 }).logicalPartConcurrency, 16);
});
