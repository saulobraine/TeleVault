'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { CacheQuotaEvictor } = require('../src/cfapi/cache-evictor');

test('CacheQuotaEvictor evicts LRU unspecified hydrated inSync files down to 80% watermark', async () => {
  const dehydrated = [];
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 0.001, // ~1,073,741 bytes; 90% = 966,367; 80% = 858,993
    dehydratePlaceholder: async (relPath) => {
      dehydrated.push(relPath);
    },
  });

  const entries = [
    { path: 'pinned.bin', size: 400_000, hydrated: true, inSync: true, pinState: 'pinned', lastAccessMs: 10 },
    { path: 'dirty.bin', size: 400_000, hydrated: true, inSync: false, pinState: 'unspecified', lastAccessMs: 20 },
    { path: 'old.bin', size: 200_000, hydrated: true, inSync: true, pinState: 'unspecified', lastAccessMs: 30 },
    { path: 'new.bin', size: 200_000, hydrated: true, inSync: true, pinState: 'unspecified', lastAccessMs: 100 },
  ];

  // Total hydrated = 1,200,000 (> 90%). Needs to drop <= 858,993 -> evicts old.bin (200k) and new.bin (200k)
  const evicted = await evictor.evictIfNeeded(entries);
  assert.deepEqual(evicted, ['old.bin', 'new.bin']);
  assert.deepEqual(dehydrated, ['old.bin', 'new.bin']);
});

test('CacheQuotaEvictor does nothing when below 90% watermark', async () => {
  const dehydrated = [];
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 1,
    dehydratePlaceholder: async (relPath) => {
      dehydrated.push(relPath);
    },
  });

  const evicted = await evictor.evictIfNeeded([
    { path: 'small.bin', size: 1024, hydrated: true, inSync: true, pinState: 'unspecified', lastAccessMs: 10 },
  ]);
  assert.deepEqual(evicted, []);
  assert.deepEqual(dehydrated, []);
});
