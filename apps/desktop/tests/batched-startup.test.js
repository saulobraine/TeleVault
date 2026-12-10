'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanDirtyVfsEntries, VfsDirtyDrainer, DEFAULT_VFS_DRAIN_BATCH_SIZE } = require('../src/engine/vfs-dirty-drainer');
const { TelemetryCollector } = require('../src/engine/telemetry-collector');
const { walkDiskRawEntries } = require('../src/main/cfapi-disk-scan-worker');

function createVfsFixture(rootDir, relSegments, content, metaObj) {
  const metaPath = path.join(rootDir, 'vfsMeta', ...relSegments);
  const dataPath = path.join(rootDir, 'vfs', ...relSegments);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.mkdirSync(path.dirname(dataPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify(metaObj));
  if (content !== null) fs.writeFileSync(dataPath, content);
  return { metaPath, dataPath };
}

test('scanDirtyVfsEntries respeita maxEntries e VfsDirtyDrainer drena em lotes atualizando getRemainingCount', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-batch-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const items = [];
  for (let i = 0; i < 5; i++) {
    items.push(createVfsFixture(cacheDir, ['：webdav{60LBI}', `item-${i}.bin`], `d-${i}`, { Dirty: true }));
  }

  const twoOnly = scanDirtyVfsEntries(cacheDir, 2);
  assert.equal(twoOnly.length, 2);

  let scanCalls = 0;
  const remainingSnapshots = [];
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    scanEntries: async (dir, maxEntries) => {
      scanCalls++;
      return scanDirtyVfsEntries(dir, maxEntries ?? 2);
    },
    batchSize: 2,
    getMaxConcurrent: () => 2,
    uploadFile: async () => {
      remainingSnapshots.push(drainer.getRemainingCount());
      await new Promise((r) => setTimeout(r, 5));
    },
    log: () => {},
  });

  await drainer.trigger();
  assert.ok(scanCalls >= 3); // reposicao deslizante pode reescanear enquanto ha itens em voo
  assert.equal(drainer.getRemainingCount(), 0);
  assert.ok(remainingSnapshots.some((n) => n === 2 || n === 1));
  for (const item of items) {
    assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
  }
});

test('TelemetryCollector usa contagem em memoria do VfsDirtyDrainer e respeita throttle >= 30s no disco', () => {
  const collector = new TelemetryCollector();
  collector._pendingVfsCount = 42;
  collector._pendingVfsScanAt = Date.now();
  const baseOpts = {
    dataDir: os.tmpdir(),
    cacheDir: path.join(os.tmpdir(), 'nonexistent-tv-cache'),
    index: { allNodes: () => [] },
    status: 'montado',
    tg: null,
    webdavServer: { active: new Map(), _uploadQueue: [] },
    isStopping: () => false,
    onChange: () => {},
    isVfsDraining: true,
    vfsDrainingCount: 42,
    vfsDrainingCleaned: 0,
  };

  const duringDrain = collector.collect(baseOpts);
  assert.equal(duringDrain.pendingSyncCount, 42);
  assert.equal(collector._pendingVfsScanning, false);

  collector._pendingVfsScanAt = Date.now() - 10_000; // 10s < 30s
  collector.collect({ ...baseOpts, isVfsDraining: false, vfsDrainingCount: null });
  assert.equal(collector._pendingVfsScanning, false, 'nao deve varrer disco antes de 30s');
});

test('TelemetryCollector preserva total real (1000 -> 997) sem cair para tamanho parcial do lote (197)', () => {
  const collector = new TelemetryCollector();
  collector._pendingVfsCount = 1000;
  collector._pendingVfsScanAt = Date.now();

  const baseOpts = {
    dataDir: os.tmpdir(),
    cacheDir: path.join(os.tmpdir(), 'nonexistent-tv-cache'),
    index: { allNodes: () => [] },
    status: 'montado',
    tg: null,
    webdavServer: { active: new Map(), _uploadQueue: [] },
    isStopping: () => false,
    onChange: () => {},
    isVfsDraining: true,
    vfsDrainingCount: 197,
    vfsDrainingCleaned: 0,
  };

  const initialSnap = collector.collect(baseOpts);
  assert.equal(initialSnap.pendingSyncCount, 1000, 'nao pode sobrescrever total real 1000 com lote parcial 197');

  const afterThreeCleaned = collector.collect({
    ...baseOpts,
    vfsDrainingCount: 194,
    vfsDrainingCleaned: 3,
  });
  assert.equal(afterThreeCleaned.pendingSyncCount, 997, 'deve decrementar 3 itens limpos em tempo real');
});

test('walkDiskRawEntries nao faz recursao em diretorios ReparsePoint desidratados no boot', () => {
  const root = 'C:\\FakeSyncRoot';
  const readdirCalls = [];
  const makeDirent = (name, isDir, isSymlink = false) => ({
    name,
    isDirectory: () => isDir,
    isSymbolicLink: () => isSymlink,
  });

  const entries = walkDiskRawEntries(root, {
    readdirSync: (dir) => {
      readdirCalls.push(dir);
      if (dir === root) {
        return [
          makeDirent('CloudOnlyFolder', true, false),
          makeDirent('HydratedFolder', true, false),
          makeDirent('root.txt', false, false),
        ];
      }
      if (dir === path.join(root, 'HydratedFolder')) {
        return [makeDirent('inside.txt', false, false)];
      }
      throw new Error(`Unexpected recursion into dehydrated dir: ${dir}`);
    },
    statSync: () => ({ size: 123, mtimeMs: 1000 }),
    isReparseDir: (fullPath) => fullPath.endsWith('CloudOnlyFolder'),
    // Default isCloudFilesDir shells out to fsutil (see 64a5623); stub it so the
    // test exercises only the reparse-skip logic, not the host's real reparse tags.
    isCloudFilesDir: () => false,
  });

  assert.equal(readdirCalls.includes(path.join(root, 'CloudOnlyFolder')), false);
  assert.equal(readdirCalls.includes(path.join(root, 'HydratedFolder')), true);
  assert.ok(entries.some((e) => e.path === 'CloudOnlyFolder' && e.type === 'dir'));
  assert.ok(entries.some((e) => e.path === 'HydratedFolder/inside.txt' && e.type === 'file'));
});

test('worker marca Cloud Files directory sem recursar no reparse point', () => {
  const root = 'C:\\FakeSyncRoot';
  const entries = walkDiskRawEntries(root, {
    readdirSync: (dir) => dir === root ? [{
      name: 'CloudDir', isDirectory: () => true, isSymbolicLink: () => false,
    }] : (() => { throw new Error('must not enumerate Cloud Files directory in worker'); })(),
    statSync: () => ({ size: 0, mtimeMs: 0 }),
    isCloudFilesDir: (p) => p.endsWith('CloudDir'),
  });
  assert.deepEqual(entries, [{ path: 'CloudDir', type: 'dir', size: 0, mtimeMs: 0, cloudFilesReparsePoint: true }]);
});

test('DEFAULT_VFS_DRAIN_BATCH_SIZE e 20 quando batchSize e maxEntries nao sao informados', async (t) => {
  assert.equal(DEFAULT_VFS_DRAIN_BATCH_SIZE, 20);

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-default20-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  for (let i = 0; i < 25; i++) {
    createVfsFixture(cacheDir, ['：webdav{60LBI}', `file-${i}.bin`], `d-${i}`, { Dirty: true });
  }

  const defaultScanned = scanDirtyVfsEntries(cacheDir);
  assert.equal(defaultScanned.length, 20);

  const observedLimits = [];
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    scanEntries: async (dir, maxEntries) => {
      observedLimits.push(maxEntries);
      return scanDirtyVfsEntries(dir, maxEntries);
    },
    getMaxConcurrent: () => 2,
    uploadFile: async () => {},
    log: () => {},
  });

  await drainer.trigger();
  assert.deepEqual(observedLimits, [20, 20]);
});

test('VfsDirtyDrainer faz reposicao deslizante (sliding window) sem esperar upload lento do lote 1', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-sliding-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const totalEntries = 6;
  const entries = [];
  for (let i = 0; i < totalEntries; i++) {
    const fixture = createVfsFixture(cacheDir, ['：webdav{60LBI}', `file-${i}.bin`], `d-${i}`, { Dirty: true });
    entries.push({ ...fixture, remotePath: `/file-${i}.bin` });
  }

  let releaseSlow;
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  let slowStartedResolve;
  const slowStarted = new Promise((resolve) => {
    slowStartedResolve = resolve;
  });
  let batch2StartedResolve;
  const batch2Started = new Promise((resolve) => {
    batch2StartedResolve = resolve;
  });

  const started = [];
  let scanCalls = 0;
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    batchSize: 3,
    getMaxConcurrent: () => 3,
    scanEntries: async (dir, maxEntries) => {
      scanCalls++;
      return scanDirtyVfsEntries(dir, maxEntries);
    },
    uploadFile: async (entry) => {
      started.push(entry.remotePath);
      if (entry.remotePath === '/file-0.bin') {
        slowStartedResolve();
        await slowGate;
        return;
      }
      if (entry.remotePath === '/file-3.bin') {
        batch2StartedResolve();
      }
      await new Promise((r) => setTimeout(r, 5));
    },
    log: () => {},
  });

  const drainPromise = drainer.trigger();
  await slowStarted;
  await Promise.race([
    batch2Started,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout esperando refill do lote 2 com item lento ativo')), 500)),
  ]);

  assert.ok(started.includes('/file-3.bin'), 'lote 2 deve iniciar antes do item lento do lote 1 terminar');
  releaseSlow();
  await drainPromise;

  assert.equal(drainer.getRemainingCount(), 0);
  for (const item of entries) {
    assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
  }
});
