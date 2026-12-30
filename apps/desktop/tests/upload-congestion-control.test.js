'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChunkRateLimiter } = require('../src/chunk-rate-limiter');
const { resolveTuning, DEFAULT_TUNING } = require('../src/tuning');

test('FLOOD_WAIT mantém concorrência conservadora após o timer até recuperação comprovada', () => {
  let now = 0;
  const limiter = new ChunkRateLimiter({ maxConcurrency: 2, minIntervalMs: 100, startIntervalMs: 100, floodIntervalMs: 500, floodMarginMs: 0, cooldownMs: 1000, recoverySuccesses: 24, now: () => now, sleep: async (ms) => { now += ms; } });
  limiter.notifyFlood(1);
  assert.equal(limiter.currentConcurrency, 1);
  now = 1001;
  assert.equal(limiter.currentConcurrency, 1, 'não deve liberar 2 workers só porque o relógio expirou');
  for (let i = 0; i < 23; i += 1) limiter.notifySuccess();
  assert.equal(limiter.currentConcurrency, 1, 'recuperação exige sequência limpa completa');
  limiter.notifySuccess();
  assert.equal(limiter.currentConcurrency, 2, 'concorrência normal volta após 24 partes limpas');
});

test('parâmetros padrão de recuperação evitam retorno agressivo à taxa máxima', () => {
  assert.ok(DEFAULT_TUNING.decayFactor >= 0.85, `decayFactor=${DEFAULT_TUNING.decayFactor}`);
  assert.ok(DEFAULT_TUNING.decayEvery >= 12, `decayEvery=${DEFAULT_TUNING.decayEvery}`);
  const tuning = resolveTuning({});
  assert.equal(tuning.decayFactor, DEFAULT_TUNING.decayFactor);
  assert.equal(tuning.decayEvery, DEFAULT_TUNING.decayEvery);
});

test('notifyFlood respeita floodIntervalMs menor que 500ms sem piso literal', () => {
  let now = 0;
  const limiter = new ChunkRateLimiter({
    maxConcurrency: 2,
    minIntervalMs: 50,
    startIntervalMs: 50,
    floodIntervalMs: 200,
    increaseFactor: 2,
    floodMarginMs: 0,
    cooldownMs: 1000,
    now: () => now,
  });
  limiter.notifyFlood(1);
  assert.equal(limiter.currentIntervalMs, 200, 'nao deve elevar floodIntervalMs=200 para piso literal 500ms');
});
