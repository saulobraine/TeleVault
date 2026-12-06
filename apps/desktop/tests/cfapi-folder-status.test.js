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
