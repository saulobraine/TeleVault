'use strict';
// Focused: SyncJobService must preserve typed result codes on item.error
// without masking human-message errors into fake codes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { SyncJobService } = require('../src/cfapi/sync-jobs');

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';

function snapshot() {
  return {
    syncRootPath: ROOT,
    indexRevision: 3,
    remoteEntries: [],
    localEntries: [{ path: 'a.txt', type: 'file', exists: true, size: 1, mtimeMs: 1, metadataKnown: true }],
    localIndexEntries: [],
    baseEntries: [],
    probes: [{ path: 'a.txt', exists: true, isPlaceholder: false }],
    placeholderCreateAtomic: false,
  };
}

async function runCase(uploadLocal) {
  const jobs = new SyncJobService({
    getSnapshot: async () => snapshot(),
    uploadLocal,
    getPlaceholder: async (relativePath) => ({ path: relativePath, exists: true, isPlaceholder: false }),
    hydratePlaceholder: async () => { throw new Error('hydrate must not be called'); },
  });
  try {
    const preview = await jobs.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
    assert.equal(preview.status, 'ready');
    const started = await jobs.start(preview.planId, preview.planRevision);
    assert.equal(started.status, 'started', JSON.stringify(started));
    let job = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      job = jobs.getStatus(started.jobId);
      if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.items.length, 1);
    return job.items[0];
  } finally {
    await jobs.shutdown();
  }
}

test('sync-jobs: typed result code reaches item.error verbatim', async () => {
  const item = await runCase(async () => ({ ok: false, error: 'headless-safe-open-capability-unavailable' }));
  assert.equal(item.state, 'failed');
  assert.equal(item.error, 'headless-safe-open-capability-unavailable');
});

test('sync-jobs: human-message result error is not masked as a code', async () => {
  const item = await runCase(async () => ({ ok: false, error: 'Local lifecycle exploded badly' }));
  assert.equal(item.state, 'failed');
  assert.equal(item.error, 'Error');
});

test('sync-jobs: result without error keeps the generic marker', async () => {
  const item = await runCase(async () => ({ ok: false }));
  assert.equal(item.state, 'failed');
  assert.equal(item.error, 'Error');
});

test('sync-jobs: thrown typed error keeps its code (pre-existing path)', async () => {
  const item = await runCase(async () => {
    throw Object.assign(new Error('mutated'), { code: 'EVERIFYFAILED' });
  });
  assert.equal(item.state, 'failed');
  assert.equal(item.error, 'EVERIFYFAILED');
});
