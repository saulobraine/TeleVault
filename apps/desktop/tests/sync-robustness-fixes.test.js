'use strict';

/**
 * Regression tests for the four production-log fixes:
 *  1. upload timeout scaled by body size (large mp4 no longer cut at 120s)
 *  2. backupIndex deletes the previous index message after pinning the new one
 *  3. findLatestIndex returns null on a truncated payload instead of throwing
 *  4. 0x80070178 (ERROR_NOT_A_CLOUD_FILE) is benign in setInSyncState
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { requestTimeoutMs, CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');
const { CfApiSyncBridge } = require('../src/cfapi/sync-bridge');
const { TelegramStorage } = require('../src/telegram');
const { INDEX_FILE_NAME } = require('../src/telegram/protocol');

const GB = 1024 * 1024 * 1024;

test('upload timeout scales with contentLength and keeps the 120s floor', () => {
  assert.ok(requestTimeoutMs(undefined, 3 * GB) >= 1_500_000, '3GB must get >= 25 min');
  assert.equal(requestTimeoutMs(undefined, 1 * 1024 * 1024), 120_000, 'small body keeps the floor');
  assert.equal(requestTimeoutMs(undefined, undefined), 120_000);
  assert.equal(requestTimeoutMs(600_000, 1), 600_000, 'configured value is the floor');
});

test('timeout grows per request, not per bridge instance', async () => {
  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: async () => ({ ok: true }),
    timeoutMs: 100,
    log: () => {},
  });
  // Same instance, two sizes: the timer is derived per call from the body size.
  assert.ok(requestTimeoutMs(bridge._timeoutMs, 3 * GB) >= 1_500_000);
  assert.equal(requestTimeoutMs(bridge._timeoutMs, undefined), 100, 'no body keeps the configured value');
});

/** Minimal fake TelegramStorage instance exposing only what the prototype uses. */
function fakeStorage(overrides = {}) {
  const calls = { upload: [], invoke: [], deleted: [], downloads: 0 };
  const storage = Object.create(TelegramStorage.prototype);
  Object.assign(storage, {
    peer: { channelId: 1 },
    log: () => {},
    _msgCache: new Map(),
    client: {
      invoke: async (req) => { calls.invoke.push(req); return {}; },
      downloadMedia: async () => { calls.downloads++; return overrides.download ? overrides.download(calls.downloads) : Buffer.from('{}'); },
    },
    uploadFile: async (filePath, fileName) => { calls.upload.push(fileName); return { msgId: 100 }; },
    deleteMessages: async (ids) => { calls.deleted.push(...ids); },
  });
  if (overrides.extra) Object.assign(storage, overrides.extra);
  return { storage, calls };
}

test('backupIndex deletes the previous index message after pinning', async () => {
  const { storage, calls } = fakeStorage();
  const json = { rev: 4, nodes: [], meta: {} };
  const msgId = await storage.backupIndex(json, require('node:os').tmpdir(), null, 42);
  assert.equal(msgId, 100);
  assert.equal(calls.upload.length, 1);
  assert.deepEqual(calls.deleted, [42], 'old index message removed inside publish');
});

test('backupIndex does not delete when there is no old message', async () => {
  const { storage, calls } = fakeStorage();
  await storage.backupIndex({ rev: 1, nodes: [], meta: {} }, require('node:os').tmpdir(), null, null);
  assert.deepEqual(calls.deleted, []);
});

test('findLatestIndex returns null on a truncated (unparsable) payload', async () => {
  const { storage, calls } = fakeStorage({
    extra: {
      _findLatestIndexMessage: async () => ({
        id: 7,
        message: '',
        media: { document: { attributes: [{ fileName: INDEX_FILE_NAME }] } },
      }),
    },
    download: () => Buffer.from('{"nodes":[{"path":'),
  });
  const result = await storage.findLatestIndex(null, null);
  assert.equal(result, null, 'truncated JSON must degrade to null');
  assert.equal(calls.downloads, 2, 'one retry before giving up');
});

test('findLatestIndex still parses a complete plaintext index', async () => {
  const payload = Buffer.from(JSON.stringify({ rev: 3, nodes: [], meta: {} }));
  const { storage } = fakeStorage({
    extra: {
      _findLatestIndexMessage: async () => ({
        id: 8,
        message: '',
        media: { document: { attributes: [{ fileName: INDEX_FILE_NAME }] } },
      }),
    },
    download: () => payload,
  });
  const result = await storage.findLatestIndex(null, null);
  assert.equal(result.msgId, 8);
  assert.equal(result.encrypted, false);
});

test('setInSyncState swallows 0x80070178 but rethrows other failures', async () => {
  const benign = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: async () => { throw new Error('cldapi: HRESULT 0x80070178 (the file is not a cloud file)'); },
    log: () => {},
  });
  await benign.setInSyncState('C:\\Sync\\a.txt', 2);

  const fatal = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: async () => { throw new Error('sidecar offline'); },
    log: () => {},
  });
  await assert.rejects(() => fatal.setInSyncState('C:\\Sync\\a.txt', 2), /sidecar offline/);
});

test('sync-bridge treats 0x80070178 as a no-op and keeps the upload going', async () => {
  const tracker = {
    mark() {}, forget() {}, move() {},
    observeLocalChange() {}, entryOf() { return null; },
    stateOf() { return 'in-sync'; },
  };
  const uploads = [];
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:\\Sync',
    fs: { stat: () => ({ isDirectory: () => false, mtimeMs: 1, size: 1 }), exists: () => true },
    tracker,
    uploads: {
      async uploadFile(p) { uploads.push(p); return { fileId: 'f', encSize: 1, size: 1 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'f', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() { throw new Error('HRESULT 0x80070178: arquivo não é cloud file'); } },
    toCfInSyncState: () => 2,
    log: () => {},
  });
  const state = await bridge.handle({ kind: 'create', path: 'C:\\Sync\\a.txt', isPlaceholder: true, at: 1 });
  assert.equal(state, 'in-sync');
  assert.deepEqual(uploads, ['C:\\Sync\\a.txt']);
});
