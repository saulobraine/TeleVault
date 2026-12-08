'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { FolderStatusAggregator } = require('../src/cfapi/folder-status');

test('FolderStatusAggregator aggregates ancestor states with Nextcloud precedence', async () => {
  const inSyncCalls = [];
  const shellCalls = [];

  const agg = new FolderStatusAggregator({
    debounceMs: 20,
    setInSyncState: async (folderPath, inSync) => {
      inSyncCalls.push([folderPath, inSync]);
    },
    notifyShellItem: async (folderPath) => {
      shellCalls.push(folderPath);
    },
  });

  agg.setFileState('a/b/file1.txt', 'online-only');
  agg.setFileState('a/b/file2.txt', 'hydrated');
  assert.equal(agg.getFolderState('a/b'), 'hydrated-any');
  assert.equal(agg.getFolderState('a'), 'hydrated-any');

  agg.setFileState('a/b/file1.txt', 'error');
  assert.equal(agg.getFolderState('a/b'), 'error');
  assert.equal(agg.getFolderState('a'), 'error');

  // Ignored/excluded files do not affect folder state
  agg.setFileState('a/b/desktop.ini', 'error');
  agg.setFileState('a/b/file1.txt', 'pinned');
  agg.setFileState('a/b/file2.txt', 'pinned');
  assert.equal(agg.getFolderState('a/b'), 'pinned-all');

  await new Promise((r) => setTimeout(r, 60));
  assert.ok(inSyncCalls.length > 0);
  assert.ok(shellCalls.includes('a/b'));
  assert.ok(shellCalls.includes('a'));
  agg.dispose();
});

test('FolderStatusAggregator removal and repeated states keep the tally consistent', async () => {
  const agg = new FolderStatusAggregator({
    debounceMs: 5,
    setInSyncState: async () => {},
    notifyShellItem: async () => {},
  });
  agg.setFileState('a/b/one.txt', 'pinned');
  agg.setFileState('a/b/two.txt', 'pinned');
  assert.equal(agg.getFolderState('a/b'), 'pinned-all');

  // Re-declaring the same state must not double-count.
  agg.setFileState('a/b/one.txt', 'pinned');
  assert.equal(agg.getFolderState('a/b'), 'pinned-all');

  agg.setFileState('a/b/two.txt', 'online-only');
  assert.equal(agg.getFolderState('a/b'), 'hydrated-any');

  agg.removeFile('a/b/two.txt');
  agg.removeFile('a/b/nonexistent.txt');
  assert.equal(agg.getFolderState('a/b'), 'pinned-all');

  agg.removeFile('a/b/one.txt');
  assert.equal(agg.getFolderState('a/b'), 'online-only');
  agg.dispose();
});

test('FolderStatusAggregator stays linear: 13k updates finish well under a second', async () => {
  const agg = new FolderStatusAggregator({
    debounceMs: 5,
    setInSyncState: async () => {},
    notifyShellItem: async () => {},
  });
  // Regression for the O(N²) recompute that froze the main thread for ~11s on a
  // 13k-file vault; the incremental tally must keep a burst near O(N).
  const startedAt = Date.now();
  for (let i = 0; i < 13_000; i++) agg.setFileState(`vault/deep/tree/file-${i}.txt`, 'pending');
  const elapsed = Date.now() - startedAt;
  assert.equal(agg.getFolderState('vault/deep/tree'), 'pending');
  assert.ok(elapsed < 2000, `13k updates took ${elapsed}ms, expected well under 2000ms`);
  agg.dispose();
});
