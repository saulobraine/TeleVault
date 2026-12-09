'use strict';
// Preview parity: a synthetic planted matrix (TEMP file, fakes only) driven
// through the real planner via SyncCore.previewDryRun in both directions.
// Every planted case asserts its exact expected status, and the per-class
// counts must equal the planted set exactly — case by case, 3 repetitions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSyncCore } = require('../src/cli/sync-core');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

function entry(entryPath, overrides = {}) {
  return {
    path: entryPath, type: 'file', exists: true, size: 10, mtimeMs: 100,
    metadataKnown: true, ...overrides,
  };
}

function ordinaryProbe(probePath) {
  return { path: probePath, exists: true, isPlaceholder: false, hydrated: true };
}

// [path, expected local-to-cloud, expected cloud-to-local], derived from the
// planner contract in sync-planner.ts (classify), not from observed output.
const MANIFEST = [
  ['conflict/both-changed.txt', 'conflict', 'conflict'],
  ['eligible/local-changed.txt', 'upload-eligible', 'conflict'],
  ['unchanged/remote-changed.txt', 'unchanged', 'conflict'],
  ['local-only/new.txt', 'upload-eligible', 'skipped-unknown'],
  ['remote-only/placeholder.txt', 'skipped-unknown', 'hydrate-explicit-only'],
  ['unchanged/same.txt', 'unchanged', 'unchanged'],
  ['conflict/no-base.txt', 'conflict', 'conflict'],
  ['conflict/type-mismatch', 'conflict', 'conflict'],
  ['vanished/remote-deleted.txt', 'vanished', 'vanished'],
  ['unknown/no-probe.txt', 'skipped-unknown', 'skipped-unknown'],
  ['folder', 'unchanged', 'unchanged'],
  ['remote-only/absent-path.txt', 'vanished', 'download-placeholder-eligible'],
];

const HARD_COUNTS = {
  'local-to-cloud': {
    conflict: 3, 'upload-eligible': 2, unchanged: 3, 'skipped-unknown': 2, vanished: 2,
  },
  'cloud-to-local': {
    conflict: 5, unchanged: 2, 'skipped-unknown': 2, vanished: 1,
    'hydrate-explicit-only': 1, 'download-placeholder-eligible': 1,
  },
};

function plantedSnapshot(syncRootPath) {
  const remoteEntries = [];
  const localEntries = [];
  const baseEntries = [];
  const probes = [];
  const add = (remote, local, base, probe) => {
    if (remote) remoteEntries.push(remote);
    if (local) localEntries.push(local);
    if (base) baseEntries.push(base);
    if (probe) probes.push(probe);
  };
  add(
    entry('conflict/both-changed.txt', { size: 20, mtimeMs: 200 }),
    entry('conflict/both-changed.txt', { size: 30, mtimeMs: 300 }),
    entry('conflict/both-changed.txt'),
    ordinaryProbe('conflict/both-changed.txt'),
  );
  add(
    entry('eligible/local-changed.txt'),
    entry('eligible/local-changed.txt', { size: 20, mtimeMs: 200 }),
    entry('eligible/local-changed.txt'),
    ordinaryProbe('eligible/local-changed.txt'),
  );
  add(
    entry('unchanged/remote-changed.txt', { size: 20, mtimeMs: 200 }),
    entry('unchanged/remote-changed.txt'),
    entry('unchanged/remote-changed.txt'),
    ordinaryProbe('unchanged/remote-changed.txt'),
  );
  add(null, entry('local-only/new.txt'), null, ordinaryProbe('local-only/new.txt'));
  add(
    entry('remote-only/placeholder.txt', { size: 50, mtimeMs: 500 }),
    entry('remote-only/placeholder.txt', { size: 50, mtimeMs: 500 }),
    entry('remote-only/placeholder.txt', { size: 50, mtimeMs: 500 }),
    { path: 'remote-only/placeholder.txt', exists: true, isPlaceholder: true, hydrated: false },
  );
  add(
    entry('unchanged/same.txt'),
    entry('unchanged/same.txt'),
    entry('unchanged/same.txt'),
    ordinaryProbe('unchanged/same.txt'),
  );
  add(
    entry('conflict/no-base.txt', { size: 20, mtimeMs: 200 }),
    entry('conflict/no-base.txt', { size: 30, mtimeMs: 300 }),
    null,
    ordinaryProbe('conflict/no-base.txt'),
  );
  add(
    entry('conflict/type-mismatch'),
    entry('conflict/type-mismatch', { type: 'dir' }),
    entry('conflict/type-mismatch'),
    ordinaryProbe('conflict/type-mismatch'),
  );
  add(
    entry('vanished/remote-deleted.txt', { exists: false }),
    entry('vanished/remote-deleted.txt'),
    entry('vanished/remote-deleted.txt'),
    ordinaryProbe('vanished/remote-deleted.txt'),
  );
  add(
    entry('unknown/no-probe.txt'),
    entry('unknown/no-probe.txt'),
    entry('unknown/no-probe.txt'),
    null,
  );
  add(
    entry('folder', { type: 'dir' }),
    entry('folder', { type: 'dir' }),
    entry('folder', { type: 'dir' }),
    ordinaryProbe('folder'),
  );
  add(
    entry('remote-only/absent-path.txt', { size: 50, mtimeMs: 500 }),
    null,
    null,
    {
      path: 'remote-only/absent-path.txt', exists: false, isPlaceholder: false,
      hydrated: false, parentChainKnown: true,
    },
  );
  return {
    syncRootPath, indexRevision: 9, remoteEntries, localEntries, baseEntries, probes,
    placeholderCreateAtomic: true,
  };
}

function countsFromManifest(directionIndex) {
  const counts = {};
  for (const row of MANIFEST) {
    const status = row[directionIndex];
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

function countsFromItems(items) {
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] || 0) + 1;
  return counts;
}

function makePlantedCore() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-parity-'));
  const rootDir = path.join(baseDir, 'root');
  fs.mkdirSync(rootDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  const plantedPath = path.join(baseDir, 'planted-snapshot.json');
  fs.writeFileSync(plantedPath, JSON.stringify(plantedSnapshot(rootDir)));
  const service = new SyncJobService({
    async getSnapshot() {
      return JSON.parse(await fs.promises.readFile(plantedPath, 'utf8'));
    },
    async uploadLocal() { return { ok: false, error: 'parity-preview-must-not-upload' }; },
    async getPlaceholder() { return null; },
    async materializePlaceholder() { assert.fail('previewDryRun must not materialize'); },
    async hydratePlaceholder() { assert.fail('previewDryRun must not hydrate'); },
  });
  const runtime = {
    syncRootPath: rootDir,
    previewDryRun: (request) => service.previewDryRun(request),
    preview: (request) => service.preview(request),
    start: (planId, planRevision) => service.start(planId, planRevision),
    getStatus: (jobId) => service.getStatus(jobId),
    cancel: (jobId) => service.cancel(jobId),
    currentRemoteVersion: async () => 9,
    close: () => service.shutdown(),
  };
  const core = createSyncCore({ runtime, probeRootSafety: async () => 'safe-local' });
  return { baseDir, rootDir, plantedPath, core };
}

async function assertParity(direction, directionIndex) {
  const { baseDir, rootDir, plantedPath, core } = makePlantedCore();
  const plantedBefore = fs.readFileSync(plantedPath, 'utf8');
  try {
    assert.deepEqual(
      countsFromManifest(directionIndex),
      HARD_COUNTS[direction],
      `${direction}: manifest interno diverge das contagens fixadas`,
    );
    const expectedConflicts = MANIFEST
      .filter((row) => row[directionIndex] === 'conflict')
      .map((row) => row[0]).sort();
    for (let repetition = 1; repetition <= 3; repetition++) {
      const result = await core.previewDryRun({
        syncRoot: rootDir, direction, scope: { kind: 'all' },
      });
      assert.equal(result.status, 'ready');
      assert.equal(
        result.items.length, MANIFEST.length,
        `${direction} rep=${repetition}: total de itens diverge do plantado`,
      );
      const byPath = new Map(result.items.map((item) => [item.path, item]));
      for (const row of MANIFEST) {
        const [casePath, expectedLocalToCloud, expectedCloudToLocal] = row;
        const expected = directionIndex === 1 ? expectedLocalToCloud : expectedCloudToLocal;
        const item = byPath.get(casePath);
        assert.ok(item, `${direction} rep=${repetition}: caso plantado ausente: ${casePath}`);
        assert.equal(
          item.status, expected,
          `${direction} rep=${repetition}: ${casePath} esperado=${expected} observado=${item.status} (${item.reason})`,
        );
      }
      assert.deepEqual(
        countsFromItems(result.items),
        HARD_COUNTS[direction],
        `${direction} rep=${repetition}: contagens por classe divergem do plantado`,
      );
      assert.deepEqual(
        result.conflicts.map((item) => item.path).sort(),
        expectedConflicts,
        `${direction} rep=${repetition}: lista de conflitos diverge da classe plantada`,
      );
    }
    assert.equal(
      fs.readFileSync(plantedPath, 'utf8'), plantedBefore,
      `${direction}: arquivo plantado em TEMP não pode mudar`,
    );
    assert.deepEqual(
      fs.readdirSync(baseDir).sort(),
      ['planted-snapshot.json', 'root'],
      `${direction}: nenhum residual além do plantado pode sobrar em TEMP`,
    );
  } finally {
    await core.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

test('paridade: local-to-cloud bate caso a caso e nas contagens plantadas (3 repetições)', async () => {
  await assertParity('local-to-cloud', 1);
});

test('paridade: cloud-to-local bate caso a caso e nas contagens plantadas (3 repetições)', async () => {
  await assertParity('cloud-to-local', 2);
});
