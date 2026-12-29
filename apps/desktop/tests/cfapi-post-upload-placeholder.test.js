'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { CfApiSyncBridge } = require('../src/cfapi/sync-bridge');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');
const { SyncStateTracker, toCfInSyncState } = require('../src/cfapi/sync-state');

function makeBridge({ uploadError = null, hasConvert = true } = {}) {
  const calls = {
    inSync: [],
    converted: [],
    notified: [],
    uploaded: [],
  };
  const placeholders = {
    async setInSyncState(filePath, state) {
      calls.inSync.push([filePath, state]);
    },
  };
  if (hasConvert) {
    placeholders.convertFileToPlaceholder = async (filePath) => {
      calls.converted.push(filePath);
    };
    placeholders.notifyShellItem = async (filePath) => {
      calls.notified.push(filePath);
    };
  }
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\SyncRoot',
    fs: {
      exists: () => true,
      stat: () => ({ isDirectory: () => false, mtimeMs: 1000, size: 128 }),
    },
    tracker: new SyncStateTracker(),
    uploads: {
      async uploadFile(filePath) {
        calls.uploaded.push(filePath);
        if (uploadError) throw uploadError;
        return { fileId: 'file-1', encSize: 160, size: 128 };
      },
      async deleteFile() {},
      async renameFile() {},
      async conflictCopy() {
        return { fileId: 'copy-1', encSize: 160, size: 128 };
      },
    },
    placeholders,
    toCfInSyncState,
    log() {},
  });
  return { bridge, calls };
}

test('post-upload converts ordinary local file to IN_SYNC placeholder without prior NOT_IN_SYNC', async () => {
  const { bridge, calls } = makeBridge();
  const absPath = 'C:\\SyncRoot\\WhatsApp Video.mp4';

  const result = await bridge.handle({
    kind: 'create',
    path: absPath,
    isPlaceholder: false,
    at: 1000,
  });

  assert.equal(result, 'in-sync');
  assert.deepEqual(calls.inSync, []);
  assert.deepEqual(calls.uploaded, [absPath]);
  assert.deepEqual(calls.converted, [absPath]);
  assert.deepEqual(calls.notified, [absPath]);
});

test('failed upload of ordinary local file does not convert to placeholder or notify shell', async () => {
  const { bridge, calls } = makeBridge({ uploadError: new Error('network down') });
  const absPath = 'C:\\SyncRoot\\Docs\\report.pdf';

  const result = await bridge.handle({
    kind: 'create',
    path: absPath,
    isPlaceholder: false,
    at: 1000,
  });

  assert.equal(result, 'not-in-sync');
  assert.deepEqual(calls.inSync, []);
  assert.deepEqual(calls.converted, []);
  assert.deepEqual(calls.notified, []);
});

test('confirmed placeholder keeps setInSyncState transitions without calling convertFileToPlaceholder', async () => {
  const { bridge, calls } = makeBridge();
  const absPath = 'C:\\SyncRoot\\Docs\\note.txt';

  const result = await bridge.handle({
    kind: 'change',
    path: absPath,
    isPlaceholder: true,
    at: 1000,
  });

  assert.equal(result, 'in-sync');
  assert.equal(calls.inSync.length, 2);
  assert.deepEqual(calls.converted, []);
  assert.deepEqual(calls.notified, []);
});

test('CfApiRemoteBridge sends safe relative path for convertFileToPlaceholder and notifyShellItem', async () => {
  const sent = [];
  const remote = new CfApiRemoteBridge({
    syncRootPath: 'C:\\SyncRoot',
    baseUrl: 'http://127.0.0.1:9999',
    token: 't',
    send: async (cmd) => {
      sent.push(cmd);
      return { ok: true };
    },
    log() {},
  });

  await remote.convertFileToPlaceholder('C:\\SyncRoot\\Docs\\video.mp4');
  await remote.notifyShellItem('C:\\SyncRoot\\Docs\\video.mp4');

  assert.deepEqual(sent, [
    { action: 'convertFileToPlaceholder', path: 'Docs/video.mp4' },
    { action: 'notifyShellItem', path: 'Docs/video.mp4', isDir: false },
  ]);

  await assert.rejects(
    remote.convertFileToPlaceholder('D:\\Outside\\video.mp4'),
    /must be inside SyncRoot/,
  );
  await assert.rejects(
    remote.notifyShellItem('D:\\Outside\\video.mp4'),
    /must be inside SyncRoot/,
  );
});
