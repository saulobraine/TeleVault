'use strict';
// P3 TetoPhase (Nota A do review do 21af157): put.ts mantém type='enviando'
// durante a fase 1 e só muda phase ('aguardando-cripto'→'recebendo').
// trackerProgressCeiling dava 1 p/ 'enviando' → o teto de preparação (10%)
// nunca pegava a fase 1 e o % roxo subia a ~100% antes do envio.
// Correção: phase precede o type no teto (exceto 'concluído').
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTracker, rebaseTrackerToSent, trackerProgressCeiling } = require('../src/webdav/tracker');

function mk(type, total, phase) {
  const active = new Map();
  const t = createTracker(active, () => {}, type, 'arq.bin', total, '/arq.bin');
  if (phase !== undefined) t.phase = phase;
  return t;
}

test('fase1: type=enviando + phase=recebendo capado em 10%', () => {
  const t = mk('enviando', 1000, 'recebendo');
  assert.equal(trackerProgressCeiling(t), 0.1);
  t.set(1000);
  assert.equal(t.done, 100, 'set(total) na fase 1 nao pode passar do teto de preparacao');
});

test('fase1: type=enviando + phase=aguardando-cripto capado em 10%', () => {
  const t = mk('enviando', 1000, 'aguardando-cripto');
  assert.equal(trackerProgressCeiling(t), 0.1);
  t.set(500);
  assert.equal(t.done, 100);
});

test('transicao p/ envio real: limpa phase, sobe por sent ate 100%', () => {
  const t = mk('enviando', 1000, 'recebendo');
  t.set(1000);
  assert.equal(t.done, 100);
  // aaedee9 limpa phase ao converter; rebase zera o done da fase 1.
  delete t.phase;
  rebaseTrackerToSent(t, 0);
  assert.equal(trackerProgressCeiling(t), 1);
  t.set(400);
  assert.equal(t.done, 400);
  t.set(1000);
  assert.equal(t.done, 1000);
});

test('download continua ceiling=1: set(500/1000) = 50%', () => {
  const t = mk('baixando', 1000);
  assert.equal(trackerProgressCeiling(t), 1);
  t.set(500);
  assert.equal(t.done, 500);
  assert.equal(Math.round((t.done / t.total) * 100), 50);
});

test("concluido nunca e preparacao mesmo com phase residual", () => {
  const t = mk('concluído', 1000, 'recebendo');
  assert.equal(trackerProgressCeiling(t), 1);
});
