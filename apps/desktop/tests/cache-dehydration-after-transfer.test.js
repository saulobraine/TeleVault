'use strict';

/**
 * Cache dehydration after a finished transfer.
 *
 * Owner: "ele é sincronizado, então fica disponível na nuvem, e o arquivo local
 * deve ser removido caso não se enquadre nas condições do cacheSizeGB" — and
 * "deve ser chamado após uma transação finalizada, seja download ou upload".
 *
 * Dehydrated, never deleted: the file stays visible and returns on open. The
 * evictor already did the right thing; the two defects were that nothing ever
 * triggered it and that a failing sidecar RPC produced an empty list silently.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CacheQuotaEvictor } = require('../src/cfapi/cache-evictor');

const MB = 1024 * 1024;

function entry(p, sizeMb, overrides = {}) {
  return {
    path: p,
    size: sizeMb * MB,
    hydrated: true,
    inSync: true,
    pinState: 'unspecified',
    lastAccessMs: 0,
    ...overrides,
  };
}

function evictor(cacheSizeGB) {
  const dehydrated = [];
  const instance = new CacheQuotaEvictor({
    cacheSizeGB,
    dehydratePlaceholder: async (relPath) => { dehydrated.push(relPath); },
  });
  return { instance, dehydrated };
}

// ---- policy ------------------------------------------------------------

test('under the 90% high watermark nothing is dehydrated', async () => {
  const { instance, dehydrated } = evictor(10);
  await instance.evictIfNeeded([entry('/a.mp4', 8000)]);
  assert.deepEqual(dehydrated, []);
});

test('over the quota, the least recently used hydrated files are dehydrated', async () => {
  const { instance, dehydrated } = evictor(10);
  const entries = [
    entry('/old.mp4', 5000, { lastAccessMs: 100 }),
    entry('/mid.mp4', 5000, { lastAccessMs: 200 }),
    entry('/new.mp4', 5000, { lastAccessMs: 300 }),
  ];
  const evicted = await instance.evictIfNeeded(entries);
  assert.deepEqual(evicted, ['/old.mp4', '/mid.mp4'], 'oldest first, down to the 80% low watermark');
  assert.deepEqual(dehydrated, ['/old.mp4', '/mid.mp4'], 'logged through the dehydrate callback');
});

test('never dehydrates a pinned file', async () => {
  const { instance, dehydrated } = evictor(10);
  const evicted = await instance.evictIfNeeded([
    entry('/pinned.mp4', 12_000, { pinState: 'pinned' }),
    entry('/free.mp4', 12_000, { pinState: 'unspecified', lastAccessMs: 1 }),
  ]);
  assert.ok(!evicted.includes('/pinned.mp4'), 'pinned is explicit user intent');
  assert.deepEqual(dehydrated, ['/free.mp4']);
});

test('never dehydrates a file that has not finished syncing', async () => {
  const { instance, dehydrated } = evictor(10);
  const evicted = await instance.evictIfNeeded([
    entry('/unsynced.mp4', 12_000, { inSync: false }),
    entry('/synced.mp4', 12_000, { inSync: true, lastAccessMs: 1 }),
  ]);
  assert.ok(!evicted.includes('/unsynced.mp4'), 'the local copy may be the only copy');
  assert.deepEqual(dehydrated, ['/synced.mp4']);
});

test('never dehydrates a file that is not hydrated', async () => {
  const { instance, dehydrated } = evictor(10);
  const evicted = await instance.evictIfNeeded([
    entry('/online-only.mp4', 50_000, { hydrated: false }),
    entry('/local.mp4', 12_000, { hydrated: true, lastAccessMs: 1 }),
  ]);
  assert.ok(!evicted.includes('/online-only.mp4'), 'nothing to reclaim there');
  assert.deepEqual(dehydrated, ['/local.mp4']);
});

test('dehydrate changes nothing in the entry list: the file stays in the index', async () => {
  const { instance } = evictor(10);
  const entries = [entry('/a.mp4', 12_000, { lastAccessMs: 1 }), entry('/b.mp4', 5_000, { lastAccessMs: 2 })];
  const evicted = await instance.evictIfNeeded(entries);
  assert.equal(entries.length, 2, 'nothing is deleted — only dehydrated');
  assert.deepEqual(evicted, ['/a.mp4']);
});

test('a zero budget disables the evictor entirely', async () => {
  const { instance, dehydrated } = evictor(0);
  assert.deepEqual(await instance.evictIfNeeded([entry('/big.mp4', 50_000)]), []);
  assert.deepEqual(dehydrated, []);
});

// ---- trigger -----------------------------------------------------------

function makeServer(extra = {}) {
  const { DriveServer } = require('../src/webdav/server');
  return new DriveServer({
    index: { get: () => null },
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tv-reclaim-')),
    log: () => {},
    reclaimDebounceMs: 40,
    ...extra,
  });
}

test('the server debounces the reclaim: a batch of completions yields one run', async () => {
  const server = makeServer();
  const calls = [];
  server.setCacheReclaimHook((reason) => calls.push(reason));

  for (let i = 0; i < 50; i++) server.requestCacheReclaim('upload');
  assert.equal(calls.length, 0, 'nothing runs before the debounce elapses');

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(calls.length, 1, 'fifty completions coalesce into one evaluation');
  assert.equal(calls[0], 'upload');
});

test('a failing reclaim hook is logged, never thrown into the transfer path', async () => {
  const logs = [];
  const server = makeServer({ log: (line) => logs.push(String(line)) });
  server.setCacheReclaimHook(() => { throw new Error('dehydrate RPC down'); });
  server.requestCacheReclaim('download');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(logs.some((line) => line.includes('Falha ao liberar espaço')), 'the failure is visible in the log');
});

test('without a hook the reclaim is a silent no-op', async () => {
  const server = makeServer();
  server.requestCacheReclaim('upload');
  await new Promise((resolve) => setTimeout(resolve, 80));
  // Nothing to assert beyond "no throw"; reaching here is the proof.
  assert.ok(true);
});

// ---- wiring ------------------------------------------------------------

test('upload and download both trigger the reclaim, and upload only when committed', () => {
  const root = path.join(__dirname, '..');
  const put = fs.readFileSync(path.join(root, 'src/webdav/put.ts'), 'utf8');
  const download = fs.readFileSync(path.join(root, 'src/webdav/download-transfer.ts'), 'utf8');
  const downloadEntry = fs.readFileSync(path.join(root, 'src/webdav/download.ts'), 'utf8');
  const runtime = fs.readFileSync(path.join(root, 'src/main/cfapi-runtime.ts'), 'utf8');
  assert.match(put, /requestCacheReclaim\?\.\('upload'\)/, 'uploads ask for a reclaim');
  assert.match(download, /requestCacheReclaim\?\.\('download'\)/, 'downloads ask for a reclaim');
  assert.match(downloadEntry, /downloadTransferRegistry/, 'GET requests use the logical download registry');
  assert.match(put, /if \(indexCommitted\)/, 'only a committed upload counts its original in the budget');
  assert.match(runtime, /setCacheReclaimHook/, 'the runtime wires the hook to the evictor');
});

test('the failed getDiskAllocationStats is logged instead of silently yielding nothing', () => {
  const helpers = fs.readFileSync(path.join(__dirname, '../src/main/cfapi-helpers.ts'), 'utf8');
  assert.match(helpers, /getDiskAllocationStats falhou/, 'a failed stats call leaves a trace');
  assert.match(helpers, /boot discovery:.*avaliado/, 'the boot pass reports what it evaluated');
  assert.match(helpers, /deps\.log\)/, 'collectEvictableEntries receives the logger');
});

test('uma falha de desidratação não aborta o lote: o próximo candidato ainda é desidratado', async () => {
  const failures = [];
  const dehydrated = [];
  const instance = new CacheQuotaEvictor({
    cacheSizeGB: 10,
    dehydratePlaceholder: async (relPath) => {
      if (relPath === '/broken.mp4') throw new Error('CfDehydratePlaceholder: not a cloud file (0x80070178)');
      dehydrated.push(relPath);
    },
    onDehydrateError: (info) => failures.push(info),
  });
  const evicted = await instance.evictIfNeeded([
    entry('/broken.mp4', 6000, { lastAccessMs: 1 }),
    entry('/ok.mp4', 6000, { lastAccessMs: 2 }),
  ]);
  assert.deepEqual(evicted, ['/ok.mp4']);
  assert.deepEqual(dehydrated, ['/ok.mp4']);
  // Aggregate per evaluation (freeze fix): 1 callback with count + first error.
  assert.equal(failures.length, 1);
  assert.equal(failures[0].failures, 1);
  assert.match(String(failures[0].firstError), /not a cloud file/);
});
