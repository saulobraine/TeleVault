'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncPlan, revalidateSyncPlan, SyncPlanInputError } = require('../src/cfapi/sync-planner');

const ROOT = 'C:\\SyncRoot';

function entry(path, overrides = {}) {
  return { path, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true, ...overrides };
}

function probe(path, overrides = {}) {
  return { path, exists: true, isPlaceholder: false, hydrated: true, ...overrides };
}

function snapshot(overrides = {}) {
  return {
    syncRootPath: ROOT,
    indexRevision: 7,
    remoteEntries: [],
    localEntries: [],
    baseEntries: [],
    probes: [],
    ...overrides,
  };
}

function item(plan, path) {
  const found = plan.items.find((candidate) => candidate.path.toLowerCase() === path.toLowerCase());
  assert.ok(found, `missing planned item ${path}`);
  return found;
}

test('selected scope normalizes index paths and expands selected directories recursively', () => {
  const plan = createSyncPlan(snapshot({
    localEntries: [
      entry('folder', { type: 'dir' }),
      entry('/folder/a.txt'),
      entry('folder/nested/b.txt', { size: 20 }),
      entry('other.txt'),
    ],
    probes: [probe('folder/a.txt'), probe('folder/nested/b.txt'), probe('other.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/folder'] } });

  assert.deepEqual(plan.items.map((candidate) => [candidate.path, candidate.status]), [
    ['folder', 'unchanged'],
    ['folder/a.txt', 'upload-eligible'],
    ['folder/nested/b.txt', 'upload-eligible'],
  ]);
  assert.deepEqual(plan.scope, { kind: 'selected', paths: ['folder'] });
});

test('all scope plans the local/remote union without turning remote-only entries into deletes', () => {
  const plan = createSyncPlan(snapshot({
    remoteEntries: [entry('/remote-only.txt')],
    localEntries: [entry('new-local.txt')],
    probes: [
      probe('remote-only.txt', { isPlaceholder: true, hydrated: false }),
      probe('new-local.txt'),
    ],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(plan, 'new-local.txt').status, 'upload-eligible');
  assert.equal(item(plan, 'remote-only.txt').status, 'skipped-unknown');
  assert.equal(plan.items.length, 2);
});

test('local-to-cloud classifies equal metadata unchanged and a local-only change upload eligible', () => {
  const plan = createSyncPlan(snapshot({
    remoteEntries: [entry('same.txt'), entry('local-change.txt')],
    localEntries: [entry('same.txt'), entry('local-change.txt', { size: 15, mtimeMs: 150 })],
    baseEntries: [entry('same.txt'), entry('local-change.txt')],
    probes: [probe('same.txt'), probe('local-change.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(plan, 'same.txt').status, 'unchanged');
  assert.equal(item(plan, 'local-change.txt').status, 'upload-eligible');
});

test('cloud-to-local requires explicit hydrate true for an unhydrated placeholder', () => {
  const current = snapshot({
    remoteEntries: [entry('cloud.bin', { size: 50, mtimeMs: 500 })],
    localEntries: [entry('cloud.bin', { size: 50, mtimeMs: 500 })],
    probes: [probe('cloud.bin', { isPlaceholder: true, hydrated: false })],
  });

  const optOut = createSyncPlan(current, { direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['cloud.bin'] } });
  const explicit = createSyncPlan(current, { direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['cloud.bin'] }, hydrate: true });
  const truthyNotBoolean = createSyncPlan(current, { direction: 'cloud-to-local', scope: { kind: 'selected', paths: ['cloud.bin'] }, hydrate: 'true' });

  assert.equal(item(optOut, 'cloud.bin').status, 'hydrate-explicit-only');
  assert.equal(item(explicit, 'cloud.bin').status, 'download-placeholder-eligible');
  assert.equal(item(truthyNotBoolean, 'cloud.bin').status, 'hydrate-explicit-only');
});

test('file/directory type mismatches conflict in both directions, including against the base snapshot', () => {
  const mismatchedSides = snapshot({
    remoteEntries: [entry('shape.txt', { type: 'file' })],
    localEntries: [entry('shape.txt', { type: 'dir' })],
    probes: [probe('shape.txt')],
  });
  const mismatchedRemote = snapshot({
    remoteEntries: [entry('shape.txt', { type: 'dir' })],
    localEntries: [entry('shape.txt', { type: 'file' })],
    probes: [probe('shape.txt')],
  });
  const mismatchedBase = snapshot({
    remoteEntries: [entry('shape.txt', { type: 'file' })],
    localEntries: [entry('shape.txt', { type: 'file' })],
    baseEntries: [entry('shape.txt', { type: 'dir' })],
    probes: [probe('shape.txt')],
  });

  for (const direction of ['local-to-cloud', 'cloud-to-local']) {
    for (const current of [mismatchedSides, mismatchedRemote, mismatchedBase]) {
      const plan = createSyncPlan(current, { direction, scope: { kind: 'all' }, hydrate: true });
      assert.equal(item(plan, 'shape.txt').status, 'conflict');
      assert.equal(item(plan, 'shape.txt').reason, 'file-directory-type-mismatch');
    }
  }
});

test('cloud-to-local never overwrites ordinary local files and leaves identical content unchanged', () => {
  const equalPlan = createSyncPlan(snapshot({
    remoteEntries: [entry('ordinary.txt')],
    localEntries: [entry('ordinary.txt')],
    probes: [probe('ordinary.txt', { isPlaceholder: false })],
  }), { direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });
  const conflictPlan = createSyncPlan(snapshot({
    remoteEntries: [entry('ordinary.txt', { size: 99, mtimeMs: 900 })],
    localEntries: [entry('ordinary.txt')],
    probes: [probe('ordinary.txt', { isPlaceholder: false })],
  }), { direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });

  assert.equal(item(equalPlan, 'ordinary.txt').status, 'unchanged');
  assert.equal(item(conflictPlan, 'ordinary.txt').status, 'conflict');
  assert.equal(item(conflictPlan, 'ordinary.txt').reason, 'refuse-to-overwrite-ordinary-local-file');
});

test('three-way divergence is conflict; missing common base never guesses an overwrite', () => {
  const bothChanged = createSyncPlan(snapshot({
    remoteEntries: [entry('both.txt', { size: 20, mtimeMs: 200 })],
    localEntries: [entry('both.txt', { size: 30, mtimeMs: 300 })],
    baseEntries: [entry('both.txt', { size: 10, mtimeMs: 100 })],
    probes: [probe('both.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });
  const noBase = createSyncPlan(snapshot({
    remoteEntries: [entry('no-base.txt', { size: 20, mtimeMs: 200 })],
    localEntries: [entry('no-base.txt', { size: 30, mtimeMs: 300 })],
    probes: [probe('no-base.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(bothChanged, 'both.txt').status, 'conflict');
  assert.equal(item(noBase, 'no-base.txt').status, 'conflict');
});

test('remote exists:false cannot become unchanged or upload/download eligible from stale fingerprints', () => {
  const current = snapshot({
    remoteEntries: [entry('remote-gone.txt', { exists: false })],
    localEntries: [entry('remote-gone.txt')],
    probes: [probe('remote-gone.txt')],
  });
  const uploadPlan = createSyncPlan(current, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  const downloadPlan = createSyncPlan(current, { direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });

  assert.equal(item(uploadPlan, 'remote-gone.txt').status, 'vanished');
  assert.equal(item(downloadPlan, 'remote-gone.txt').status, 'vanished');
  assert.ok(!['unchanged', 'upload-eligible', 'download-placeholder-eligible'].includes(item(uploadPlan, 'remote-gone.txt').status));
});

test('base exists:false is not used as a common version; divergent present sides conflict', () => {
  const plan = createSyncPlan(snapshot({
    remoteEntries: [entry('no-common-base.txt', { size: 20, mtimeMs: 200 })],
    localEntries: [entry('no-common-base.txt', { size: 30, mtimeMs: 300 })],
    baseEntries: [entry('no-common-base.txt', { exists: false, size: 30, mtimeMs: 300 })],
    probes: [probe('no-common-base.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(plan, 'no-common-base.txt').snapshot.baseFingerprint.includes('exists:0'), true);
  assert.equal(item(plan, 'no-common-base.txt').status, 'conflict');

  const oneSided = createSyncPlan(snapshot({
    localEntries: [entry('new-local.txt')],
    baseEntries: [entry('new-local.txt', { exists: false })],
    probes: [probe('new-local.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(item(oneSided, 'new-local.txt').status, 'upload-eligible', 'a genuinely absent remote index entry plus a confirmed local file is a one-sided new local item');
});

test('unknown probes fail closed, while exists:false is classified vanished in either direction', () => {
  const plan = createSyncPlan(snapshot({
    remoteEntries: [entry('unknown.txt'), entry('gone.txt')],
    localEntries: [entry('unknown.txt'), entry('gone.txt')],
    probes: [
      { path: 'unknown.txt', exists: true },
      probe('gone.txt', { exists: false, isPlaceholder: false }),
    ],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(plan, 'unknown.txt').status, 'skipped-unknown');
  assert.equal(item(plan, 'gone.txt').status, 'vanished');
  assert.ok(plan.items.every((candidate) => !['upload-eligible', 'download-placeholder-eligible'].includes(candidate.status)));
  const cloudPlan = createSyncPlan(snapshot({
    remoteEntries: [entry('gone-cloud.txt')],
    localEntries: [entry('gone-cloud.txt')],
    probes: [probe('gone-cloud.txt', { exists: false, isPlaceholder: true, hydrated: false })],
  }), { direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true });
  assert.equal(item(cloudPlan, 'gone-cloud.txt').status, 'vanished');
});

test('selected and snapshot paths reject traversal, UNC and paths outside SyncRoot', () => {
  for (const bad of ['../escape.txt', 'folder/../../escape.txt', '\\\\server\\share\\file', 'D:\\outside.txt', 'C:\\SyncRootSibling\\file']) {
    assert.throws(
      () => createSyncPlan(snapshot(), { direction: 'local-to-cloud', scope: { kind: 'selected', paths: [bad] } }),
      SyncPlanInputError,
      `should reject ${bad}`,
    );
  }
  assert.throws(
    () => createSyncPlan(snapshot({ localEntries: [entry('C:\\Outside\\file.txt')] }), { direction: 'local-to-cloud', scope: { kind: 'all' } }),
    SyncPlanInputError,
  );
  assert.throws(() => createSyncPlan(snapshot({ syncRootPath: '\\\\server\\share' }), { direction: 'local-to-cloud', scope: { kind: 'all' } }), SyncPlanInputError);
});

test('Win32 aliases, ADS, and reserved device basenames are rejected while valid relative names survive', () => {
  const invalidPaths = [
    'file.',
    'file.txt.',
    'file ',
    'file.txt ',
    'file.txt:stream',
    'CON', 'con.txt',
    'PRN.log', 'AUX', 'nul.backup',
    'COM1', 'com9.txt', 'COM¹.txt', 'com².txt', 'COM³.txt',
    'LPT1', 'lpt9.log', 'LPT¹.txt', 'lpt².txt', 'LPT³.txt',
    'folder/NUL .txt',
  ];
  for (const invalidPath of invalidPaths) {
    assert.throws(
      () => createSyncPlan(snapshot(), { direction: 'local-to-cloud', scope: { kind: 'selected', paths: [invalidPath] } }),
      SyncPlanInputError,
      `should reject Win32 alias/reserved name ${invalidPath}`,
    );
  }
  assert.throws(() => createSyncPlan(snapshot({ syncRootPath: 'C:\\CON\\SyncRoot' }), { direction: 'local-to-cloud', scope: { kind: 'all' } }), SyncPlanInputError);

  const valid = createSyncPlan(snapshot({
    localEntries: [entry('folder/valid report.txt'), entry('folder/COM0.txt'), entry('folder/LPT10.txt')],
    probes: [probe('folder/valid report.txt'), probe('folder/COM0.txt'), probe('folder/LPT10.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['folder/valid report.txt', 'folder/COM0.txt', 'folder/LPT10.txt'] } });
  assert.deepEqual(valid.items.map((candidate) => candidate.path), [
    'folder/COM0.txt', 'folder/LPT10.txt', 'folder/valid report.txt',
  ]);
});

test('case aliases collapse to one Win32 target; duplicate snapshot targets are rejected', () => {
  const plan = createSyncPlan(snapshot({
    localEntries: [entry('folder/Report.txt')],
    probes: [probe('folder/Report.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['folder/Report.txt', 'FOLDER/report.TXT'] } });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.scope.paths.length, 1);
  assert.throws(() => createSyncPlan(snapshot({
    localEntries: [entry('folder/Report.txt'), entry('FOLDER/report.TXT')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } }), SyncPlanInputError);
});

test('plan captures index revision and fingerprints for explicit revalidation', () => {
  const original = snapshot({
    remoteEntries: [entry('same.txt')],
    localEntries: [entry('same.txt')],
    probes: [probe('same.txt')],
  });
  const plan = createSyncPlan(original, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(item(plan, 'same.txt').status, 'unchanged');
  assert.equal(revalidateSyncPlan(plan, original).valid, true);
  assert.deepEqual(revalidateSyncPlan(plan, { ...original, indexRevision: 8 }), {
    valid: false,
    reason: 'index-revision-changed',
    stalePaths: [],
  });
  const changed = snapshot({
    ...original,
    localEntries: [entry('same.txt', { size: 10, mtimeMs: 101 })],
  });
  assert.deepEqual(revalidateSyncPlan(plan, changed), {
    valid: false,
    reason: 'snapshot-changed',
    stalePaths: ['same.txt'],
  });
  const newRemoteIdentity = snapshot({
    ...original,
    remoteEntries: [entry('same.txt', { fileId: 'new-remote-version' })],
  });
  assert.deepEqual(revalidateSyncPlan(plan, newRemoteIdentity), {
    valid: false,
    reason: 'snapshot-changed',
    stalePaths: ['same.txt'],
  });
});

test('all scope invalidates when entries are added or removed after preview', () => {
  const initial = snapshot({
    remoteEntries: [entry('kept.txt')],
    localEntries: [entry('kept.txt')],
    probes: [probe('kept.txt')],
  });
  const plan = createSyncPlan(initial, { direction: 'local-to-cloud', scope: { kind: 'all' } });
  const added = snapshot({
    ...initial,
    remoteEntries: [...initial.remoteEntries, entry('new.txt')],
    localEntries: [...initial.localEntries, entry('new.txt')],
    probes: [...initial.probes, probe('new.txt')],
  });
  const removed = snapshot({
    ...initial,
    remoteEntries: [],
    localEntries: [],
    probes: [],
  });

  assert.equal(revalidateSyncPlan(plan, added).reason, 'snapshot-changed');
  assert.ok(revalidateSyncPlan(plan, added).stalePaths.includes('new.txt'));
  assert.equal(revalidateSyncPlan(plan, removed).reason, 'snapshot-changed');
  assert.ok(revalidateSyncPlan(plan, removed).stalePaths.includes('kept.txt'));
});

test('selected directory scope invalidates when a new descendant appears after preview', () => {
  const initial = snapshot({
    remoteEntries: [entry('folder', { type: 'dir' }), entry('folder/old.txt')],
    localEntries: [entry('folder', { type: 'dir' }), entry('folder/old.txt')],
    probes: [probe('folder/old.txt')],
  });
  const plan = createSyncPlan(initial, {
    direction: 'local-to-cloud',
    scope: { kind: 'selected', paths: ['/folder'] },
  });
  const withNewChild = snapshot({
    ...initial,
    remoteEntries: [...initial.remoteEntries, entry('folder/new.txt')],
    localEntries: [...initial.localEntries, entry('folder/new.txt')],
    probes: [...initial.probes, probe('folder/new.txt')],
  });

  const result = revalidateSyncPlan(plan, withNewChild);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'snapshot-changed');
  assert.ok(result.stalePaths.includes('folder/new.txt'));
});

test('trusted content hash refines equality; fallback documents size+mtime limitation', () => {
  const differentHash = createSyncPlan(snapshot({
    remoteEntries: [entry('same-meta.txt', { contentHash: 'aaa' })],
    localEntries: [entry('same-meta.txt', { contentHash: 'bbb' })],
    probes: [probe('same-meta.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });
  const noHash = createSyncPlan(snapshot({
    remoteEntries: [entry('same-meta.txt')],
    localEntries: [entry('same-meta.txt')],
    probes: [probe('same-meta.txt')],
  }), { direction: 'local-to-cloud', scope: { kind: 'all' } });

  assert.equal(item(differentHash, 'same-meta.txt').status, 'conflict');
  assert.equal(item(noHash, 'same-meta.txt').status, 'unchanged');
});
