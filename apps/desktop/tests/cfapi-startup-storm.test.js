'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CfApiManager,
  FETCH_LISTING_CACHE_TTL_MS,
  FETCH_LISTING_CACHE_MAX_ENTRIES,
  FETCH_RPC_DEADLINE_MS,
} = require('../src/cfapi');
const {
  collectEvictableEntries,
  getSidecarCacheStats,
  resetDiskStatsErrorLogState,
} = require('../src/main/cfapi-helpers');
const { IndexStore } = require('../src/index-store');

function makeFakeIndexStore(nodesByDir) {
  let listCalls = 0;
  return {
    get listCalls() { return listCalls; },
    list(dir) {
      listCalls++;
      return nodesByDir[dir] || [];
    },
    walk() { return []; },
  };
}

describe('Frente 2 — CFAPI fetchPlaceholders cache, LRU, invalidation and deadline', () => {
  it('uses a 15s-30s cache TTL and invalidates per directory', () => {
    assert.ok(FETCH_LISTING_CACHE_TTL_MS >= 15_000 && FETCH_LISTING_CACHE_TTL_MS <= 30_000);
    assert.ok(FETCH_LISTING_CACHE_MAX_ENTRIES >= 64);
    assert.ok(FETCH_RPC_DEADLINE_MS > 0 && FETCH_RPC_DEADLINE_MS < 2000);

    const store = makeFakeIndexStore({ '/': [{ path: '/a.txt', type: 'file', size: 1, mtime: 1 }] });
    const manager = new CfApiManager({
      syncRootPath: 'C:\\SyncRoot',
      driveServer: { port: 1234 },
      indexStore: store,
      log: () => {},
    });

    manager._setCachedListing('/|*', [{ name: 'a.txt' }], Date.now());
    manager._setCachedListing('/docs|*', [{ name: 'b.txt' }], Date.now());
    manager.invalidatePlaceholderCache('/docs');

    assert.ok(manager._getCachedListing('/|*'));
    assert.equal(manager._getCachedListing('/docs|*'), null);
  });

  it('evicts oldest entry when LRU cache exceeds max entries', () => {
    const store = makeFakeIndexStore({});
    const manager = new CfApiManager({
      syncRootPath: 'C:\\SyncRoot',
      driveServer: { port: 1234 },
      indexStore: store,
      log: () => {},
    });

    const now = Date.now();
    for (let i = 0; i <= FETCH_LISTING_CACHE_MAX_ENTRIES; i++) {
      manager._setCachedListing(`/d${i}|*`, [{ name: `f${i}` }], now);
    }
    assert.equal(manager._getCachedListing('/d0|*'), null);
    assert.ok(manager._getCachedListing(`/d${FETCH_LISTING_CACHE_MAX_ENTRIES}|*`));
  });

  it('drops late fetchPlaceholders reply when elapsedMs >= FETCH_RPC_DEADLINE_MS', async () => {
    const logs = [];
    const written = [];
    const store = makeFakeIndexStore({ '/': [] });
    const manager = new CfApiManager({
      syncRootPath: 'C:\\SyncRoot',
      driveServer: { port: 1234 },
      indexStore: store,
      log: (...args) => logs.push(args.join(' ')),
    });
    manager.writeSidecarMessage = (payload) => written.push(payload);
    const origNow = Date.now;
    let tick = 0;
    Date.now = () => {
      tick++;
      // Call 1 = startedAt, subsequent calls >= deadline
      return tick === 1 ? 1000 : 1000 + FETCH_RPC_DEADLINE_MS + 50;
    };
    try {
      await manager._handleFetchPlaceholdersRpcDebounced({ rpc: 'fetchPlaceholders', reqId: 99, dir: '/', pattern: '*' });
    } finally {
      Date.now = origNow;
    }
    assert.equal(written.length, 0);
    assert.ok(logs.some((line) => line.includes('reply descartado') && line.includes('reqId=99')));
  });
});

describe('Frente 2 — getDiskAllocationStats uses relative root path and rate-limits error logs', () => {
  it('sends path: "" and rate-limits identical errors', async () => {
    resetDiskStatsErrorLogState();
    const sent = [];
    const logs = [];
    const fakeJournal = { get: () => undefined };
    const send = async (cmd) => {
      sent.push(cmd);
      throw new Error('refusing to process reparse-point root');
    };

    const first = await collectEvictableEntries('C:\\SyncRoot', fakeJournal, send, (...a) => logs.push(a.join(' ')));
    const second = await collectEvictableEntries('C:\\SyncRoot', fakeJournal, send, (...a) => logs.push(a.join(' ')));

    assert.deepEqual(first, []);
    assert.deepEqual(second, []);
    assert.equal(sent[0].path, '');
    assert.equal(sent[1].path, '');
    assert.ok(logs.length <= 2);
    assert.ok(logs.some((line) => line.includes('cota desabilitada')));

    const statsSent = [];
    await getSidecarCacheStats('C:\\SyncRoot', 10, async (cmd) => {
      statsSent.push(cmd);
      return { totalAllocatedBytes: 0, hydratedFiles: [], skippedCount: 0 };
    });
    assert.equal(statsSent[0].path, '');
  });
});

describe('Frente 2 — IndexStore isLoaded guard and tmp hygiene', () => {
  it('skips duplicate local load() unless forceReload is set and sweeps orphan tmp files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-idx-test-'));
    try {
      const idxPath = path.join(dir, 'indice.json');
      fs.writeFileSync(idxPath, JSON.stringify({ nodes: [], meta: {} }), 'utf8');
      const deadTmp = path.join(dir, 'indice.json.tmp-999999-dead');
      const oldTmp = path.join(dir, `indice.json.tmp-${process.pid}-old`);
      fs.writeFileSync(deadTmp, '{}', 'utf8');
      fs.writeFileSync(oldTmp, '{}', 'utf8');
      const oldDate = new Date(Date.now() - 20 * 60_000);
      fs.utimesSync(oldTmp, oldDate, oldDate);

      let readCalls = 0;
      const store = new IndexStore(idxPath, {
        fs: {
          mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
          readFileSync: (p, enc) => { readCalls++; return fs.readFileSync(p, enc); },
          writeFileSync: (p, data) => fs.writeFileSync(p, data),
          writeFileExclusiveSync: (p, data) => fs.writeFileSync(p, data, { flag: 'wx' }),
          renameSync: (from, to) => fs.renameSync(from, to),
          unlinkSync: (p) => fs.unlinkSync(p),
        },
      });

      assert.equal(store.isLoaded(), false);
      assert.equal(store.load(), true);
      assert.equal(store.isLoaded(), true);
      assert.equal(readCalls, 1);
      assert.equal(fs.existsSync(deadTmp), false);
      assert.equal(fs.existsSync(oldTmp), false);

      // Second call without forceReload must skip reading disk.
      assert.equal(store.load(), true);
      assert.equal(readCalls, 1);

      // Explicit forceReload reads disk again.
      assert.equal(store.load(undefined, { forceReload: true }), true);
      assert.equal(readCalls, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unlinks tmp file when rename throws in _writePayload', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-idx-unlink-'));
    try {
      const idxPath = path.join(dir, 'indice.json');
      fs.writeFileSync(idxPath, JSON.stringify({ nodes: [], meta: {} }), 'utf8');
      const unlinked = [];
      const store = new IndexStore(idxPath, {
        fs: {
          mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
          readFileSync: (p, enc) => fs.readFileSync(p, enc),
          writeFileSync: (p, data) => fs.writeFileSync(p, data),
          writeFileExclusiveSync: (p, data) => fs.writeFileSync(p, data, { flag: 'wx' }),
          renameSync: () => { throw new Error('simulated rename failure'); },
          unlinkSync: (p) => { unlinked.push(p); if (fs.existsSync(p)) fs.unlinkSync(p); },
        },
      });
      store.load();
      store.mkdirp('/nova', true);
      await assert.rejects(() => store.saveNow(), /simulated rename failure/);
      const tmpPath = unlinked.find((p) => p.includes('.tmp-'));
      assert.ok(tmpPath);
      assert.equal(fs.existsSync(tmpPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
