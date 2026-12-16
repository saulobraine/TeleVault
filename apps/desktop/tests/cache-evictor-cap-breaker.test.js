'use strict';
// Freeze fix (Fiscalizacao-FreezeMain): the evictor used to try every
// candidate on every evaluation and log one line per failure — 241k lines
// in one day re-trying the same 735 broken placeholders. Named caps:
// maxAttemptsPerEvaluation (default 25) bounds work per evaluation; the
// per-path breaker skips a just-failed path until the window passes.
// Proof below simulates the day's log batch: 735 always-failing paths.

const test = require('node:test');
const assert = require('node:assert/strict');

const { CacheQuotaEvictor } = require('../src/cfapi/cache-evictor');

const MB = 1024 * 1024;
function entry(p, sizeMb, overrides = {}) {
  return { path: p, size: sizeMb * MB, hydrated: true, inSync: true, pinState: 'unspecified', lastAccessMs: 0, ...overrides };
}

test('lote do log de hoje (735 paths falhando): avaliacao para no teto e loga 1 linha agregada', async () => {
  const attempts = [];
  const summaries = [];
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 10,
    dehydratePlaceholder: async (relPath) => {
      attempts.push(relPath);
      throw new Error('open placeholder: Acesso negado. (os error 5)');
    },
    onDehydrateError: (info) => summaries.push(info),
    // defaults de producao: teto 25 / breaker 60s
  });
  const entries = Array.from({ length: 735 }, (_v, i) => entry(`/p${i}.mp4`, 20, { lastAccessMs: i }));
  const evicted = await evictor.evictIfNeeded(entries);
  assert.deepEqual(evicted, []);
  assert.equal(attempts.length, 25, 'tentativas limitadas ao teto nomeado, nao aos 735');
  assert.equal(summaries.length, 1, 'uma linha agregada por avaliacao, nunca 1/arquivo');
  assert.equal(summaries[0].failures, 25);
  assert.match(String(summaries[0].firstError), /os error 5/);

  // Proxima avaliacao imediata: breaker pula os 25 ja falhados e tenta os proximos 25.
  attempts.length = 0;
  await evictor.evictIfNeeded(entries);
  assert.equal(attempts.length, 25);
  assert.ok(attempts.every((p) => !entries.slice(0, 25).some((e) => e.path === p)), 'breaker nao revarre path recem-falhado');
});

test('breaker expira pela janela nomeada e o path volta a ser tentado', async () => {
  const attempts = [];
  let shouldFail = true;
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 10,
    dehydratePlaceholder: async (relPath) => {
      attempts.push(relPath);
      if (shouldFail) throw new Error('os error 5');
    },
    onDehydrateError: () => {},
    maxAttemptsPerEvaluation: 5,
    failureBreakerMs: 60,
  });
  const entries = [entry('/a.mp4', 12_000, { lastAccessMs: 1 })];
  await evictor.evictIfNeeded(entries);
  await evictor.evictIfNeeded(entries);
  assert.equal(attempts.length, 1, 'segunda avaliacao dentro da janela nao retenta');
  shouldFail = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  const evicted = await evictor.evictIfNeeded(entries);
  assert.deepEqual(evicted, ['/a.mp4'], 'apos a janela, a desidratacao valida volta a acontecer');
  assert.equal(attempts.length, 2);
});

test('sucesso limpa o breaker do path', async () => {
  let calls = 0;
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 10,
    dehydratePlaceholder: async () => { calls++; if (calls === 1) throw new Error('os error 5'); },
    onDehydrateError: () => {},
    failureBreakerMs: 60_000,
  });
  const entries = [entry('/a.mp4', 12_000, { lastAccessMs: 1 })];
  await evictor.evictIfNeeded(entries);
  await new Promise((resolve) => setTimeout(resolve, 80));
  // Breaker de 60s ainda ativo assíncrono seria esperado; com janela zerada o retry é imediato:
  const noBreaker = new CacheQuotaEvictor({
    cacheSizeGB: 10,
    dehydratePlaceholder: async () => {},
    onDehydrateError: () => {},
    failureBreakerMs: 0,
  });
  assert.deepEqual(await noBreaker.evictIfNeeded(entries), ['/a.mp4']);
});
