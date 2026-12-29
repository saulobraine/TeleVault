'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CacheQuotaEvictor } = require('../src/cfapi/cache-evictor');

const MB = 1024 * 1024;
function entry(relPath, sizeMb, lastAccessMs) {
  return { path: relPath, size: sizeMb * MB, hydrated: true, inSync: true, pinState: 'unspecified', lastAccessMs };
}

test('CacheQuotaEvictor applies exponential per-path backoff (5m -> 15m -> 1h -> 6h) and clears on success', async () => {
  let now = 1_000_000;
  let shouldFail = true;
  const attempts = [];
  const summaries = [];
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 1,
    nowMs: () => now,
    dehydratePlaceholder: async (relPath) => {
      attempts.push(relPath);
      if (shouldFail) throw new Error('os error 5');
    },
    onDehydrateError: (info) => summaries.push(info),
  });

  const entries = [entry('/broken.mp4', 1200, 1)];
  await evictor.evictIfNeeded(entries); // fail #1 -> retryAt +5m
  assert.equal(attempts.length, 1);
  assert.deepEqual(summaries[0].sample, ['/broken.mp4']);

  now += 4 * 60_000;
  await evictor.evictIfNeeded(entries); // still in 5m backoff
  assert.equal(attempts.length, 1);

  now += 60_000 + 1; // +5m
  await evictor.evictIfNeeded(entries); // fail #2 -> retryAt +15m
  assert.equal(attempts.length, 2);

  now += 14 * 60_000;
  await evictor.evictIfNeeded(entries); // still in 15m backoff
  assert.equal(attempts.length, 2);

  now += 60_000 + 1; // +15m
  shouldFail = false;
  const evicted = await evictor.evictIfNeeded(entries);
  assert.deepEqual(evicted, ['/broken.mp4']);
  assert.equal(evictor.trackedBackoffCount, 0);
});

test('CacheQuotaEvictor skips backed-off failures and advances to healthy candidates with clear summary', async () => {
  let now = 1_000_000;
  const summaries = [];
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 1,
    nowMs: () => now,
    maxAttemptsPerEvaluation: 2,
    dehydratePlaceholder: async (relPath) => {
      if (relPath.startsWith('/bad')) throw new Error('os error 5');
    },
    onDehydrateError: (info) => summaries.push(info),
  });

  const entries = [
    entry('/bad1.mp4', 400, 1),
    entry('/bad2.mp4', 400, 2),
    entry('/good1.mp4', 400, 3),
    entry('/good2.mp4', 400, 4),
  ];

  // First run hits bad1, bad2 and hits maxAttempts=2
  assert.deepEqual(await evictor.evictIfNeeded(entries), []);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].failures, 2);
  assert.equal(summaries[0].skippedBackoff, 0);
  assert.equal(summaries[0].evicted, 0);

  // Second run skips bad1, bad2 in backoff and evicts good1, good2 down below 80%
  now += 1_000;
  assert.deepEqual(await evictor.evictIfNeeded(entries), ['/good1.mp4', '/good2.mp4']);
});

test('CacheQuotaEvictor caps _pathBackoff size to prevent unbounded memory growth', async () => {
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 1,
    maxAttemptsPerEvaluation: 10,
    maxBackoffEntries: 3,
    dehydratePlaceholder: async () => { throw new Error('os error 5'); },
    onDehydrateError: () => {},
  });

  const entries = Array.from({ length: 6 }, (_v, i) => entry(`/bad${i}.mp4`, 300, i));
  await evictor.evictIfNeeded(entries);
  assert.equal(evictor.trackedBackoffCount, 3);
});
