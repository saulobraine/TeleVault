'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chunkFiles, parseTapSummary, isCompleteTapSummary, runBatches } = require('../scripts/run-tests-batched');

test('divide a lista em lotes estáveis sem perder ou duplicar arquivos', () => {
  const files = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'e.test.js'];
  const batches = chunkFiles(files, 2);
  assert.deepEqual(batches, [
    ['a.test.js', 'b.test.js'],
    ['c.test.js', 'd.test.js'],
    ['e.test.js'],
  ]);
  assert.deepEqual(batches.flat(), files);
});

test('rejeita tamanho de lote inválido', () => {
  assert.throws(() => chunkFiles(['a.test.js'], 0), /inteiro positivo/);
  assert.throws(() => chunkFiles([], 1.5), /inteiro positivo/);
});

test('não permite que uma suíte vazia seja reportada como aprovada', () => {
  assert.throws(() => runBatches({ files: [] }), /Nenhum arquivo \*\.test\.js encontrado/);
});

test('extrai contagens do resumo TAP sem confundir suites sem testes', () => {
  assert.deepEqual(parseTapSummary([
    'TAP version 13',
    '1..2',
    'ok 1 - first',
    'not ok 2 - second',
    '# tests 2',
    '# pass 1',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ].join('\n')), {
    tests: 2,
    passed: 1,
    failed: 1,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  });
  assert.equal(parseTapSummary('TAP version 13').tests, null);
});

test('não aceita resumo TAP incompleto, vazio ou com contagens inconsistentes', () => {
  assert.equal(isCompleteTapSummary({ tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 }), false);
  assert.equal(isCompleteTapSummary({ tests: 2, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 }), false);
  assert.equal(isCompleteTapSummary({ tests: 1, passed: 1, failed: null, cancelled: 0, skipped: 0, todo: 0 }), false);
  assert.equal(isCompleteTapSummary({ tests: 2, passed: 1, failed: 1, cancelled: 0, skipped: 0, todo: 0 }), true);
});
