'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CfApiRemoteBridge, isUploadInProgressBody, parseRetryAfterMs } = require('../src/cfapi/upload-bridge');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const {
  CfApiSyncBridge,
  isServiceUnavailableError,
  isUploadInProgressError,
  readRetryAfterMs,
} = require('../src/cfapi/sync-bridge');
const { SyncStateTracker, toCfInSyncState } = require('../src/cfapi/sync-state');

function createFakeBridge({ uploads, log = () => {}, onServiceUnavailable, onUploadInProgress }) {
  const tracker = new SyncStateTracker();
  const fsAdapter = {
    exists: () => true,
    stat: () => ({ isDirectory: () => false, mtimeMs: 1000, size: 10 }),
  };
  const placeholders = {
    setInSyncState: async () => {},
  };
  return new CfApiSyncBridge({
    syncRootPath: 'C:/TeleVault',
    fs: fsAdapter,
    tracker,
    uploads,
    placeholders,
    toCfInSyncState,
    log,
    now: () => 10_000,
    onServiceUnavailable,
    onUploadInProgress,
  });
}

test('parseRetryAfterMs parses delta-seconds, HTTP-date and clamps bounds', () => {
  assert.equal(parseRetryAfterMs('1'), 1000);
  assert.equal(parseRetryAfterMs('0'), 100);
  assert.equal(parseRetryAfterMs('999'), 300_000);
  assert.equal(parseRetryAfterMs(['2']), 2000);
  assert.equal(parseRetryAfterMs('invalid'), undefined);
  assert.equal(parseRetryAfterMs(undefined), undefined);
  const futureDate = new Date(10_000 + 4000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, 10_000), 4000);
});

test('sync-bridge detects 503 Retry-After and notifies controlled backoff', async () => {
  const reported = [];
  const bridge = createFakeBridge({
    uploads: {
      uploadFile: async () => {
        throw Object.assign(new Error('503'), {
          code: 'ESERVICEUNAVAILABLE',
          httpStatus: 503,
          retryAfterMs: 2500,
        });
      },
      deleteFile: async () => {},
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'x', encSize: 0, size: 0 }),
    },
    onServiceUnavailable: (ms) => reported.push(ms),
  });

  const state = await bridge.handle({
    kind: 'change',
    path: 'C:/TeleVault/a.txt',
    isPlaceholder: false,
    at: 10_000,
  });
  assert.equal(state, 'not-in-sync');
  assert.equal(bridge.hasPendingPath('C:/TeleVault/a.txt'), true);
  assert.deepEqual(reported, [2500]);
  assert.equal(isServiceUnavailableError({ httpStatus: 503 }), true);
  assert.equal(readRetryAfterMs({ retryAfterMs: 1500 }), 1500);
});

test('sync-bridge coalesces concurrent edits and replays once after in-flight upload finishes', async () => {
  let uploadCalls = 0;
  let releaseFirst;
  let resolveSecondDone;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const secondDone = new Promise((resolve) => { resolveSecondDone = resolve; });
  const bridge = createFakeBridge({
    uploads: {
      uploadFile: async () => {
        uploadCalls++;
        if (uploadCalls === 1) await firstGate;
        if (uploadCalls === 2) resolveSecondDone();
        return { fileId: `id-${uploadCalls}`, encSize: 10, size: 10 };
      },
      deleteFile: async () => {},
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'x', encSize: 0, size: 0 }),
    },
  });

  const first = bridge.handle({ kind: 'create', path: 'C:/TeleVault/doc.pdf', isPlaceholder: false, at: 10_000 });
  const second = bridge.handle({ kind: 'change', path: 'c:/televault/doc.pdf', isPlaceholder: false, at: 10_050 });
  const third = bridge.handle({ kind: 'change', path: 'C:/TeleVault/doc.pdf', isPlaceholder: false, at: 10_090 });
  releaseFirst();
  const [firstState, secondState, thirdState] = await Promise.all([first, second, third]);
  await secondDone;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstState, 'not-in-sync');
  assert.equal(secondState, 'not-in-sync');
  assert.equal(thirdState, 'not-in-sync');
  assert.equal(uploadCalls, 2);
  assert.equal(bridge.hasInFlightUpload('C:/TeleVault/doc.pdf'), false);
});

test('lifecycle 503 backoff increments streak only once per active window', async () => {
  const now = 100_000;
  const lifecycle = new CfApiLifecycle({
    syncRootPath: 'C:/TeleVault',
    fs: { exists: () => true, stat: () => ({ isDirectory: () => false, mtimeMs: 1000, size: 10 }) },
    uploads: {
      uploadFile: async () => {
        throw Object.assign(new Error('503'), { code: 'ESERVICEUNAVAILABLE', httpStatus: 503, retryAfterMs: 1000 });
      },
      deleteFile: async () => {},
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'x', encSize: 0, size: 0 }),
    },
    placeholders: { setInSyncState: async () => {} },
    log: () => {},
    now: () => now,
  });
  lifecycle.start();
  try {
    lifecycle._scheduleServiceUnavailableBackoff(1000);
    lifecycle._scheduleServiceUnavailableBackoff(1000);
    lifecycle._scheduleServiceUnavailableBackoff(1000);
    lifecycle._scheduleServiceUnavailableBackoff(1000);
    assert.equal(lifecycle._serviceUnavailableStreak, 1);
    assert.equal(lifecycle._serviceUnavailableUntil, now + 1000);
  } finally {
    await lifecycle.stop();
  }
});

test('upload-bridge maps 409/423/500 active publication message to EUPLOADINPROGRESS', async () => {
  assert.equal(isUploadInProgressBody('Já existe uma publicação ativa para /a.txt.'), true);
  assert.equal(isUploadInProgressBody('pasta pai inexistente'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ub-'));
  const localFile = path.join(tmpDir, 'a.txt');
  fs.writeFileSync(localFile, 'hello');
  let nextStatus = 423;
  const server = http.createServer((req, res) => {
    if (req.method === 'PROPFIND') {
      res.writeHead(207, { 'Content-Type': 'application/xml' });
      res.end('<D:multistatus><D:response><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>');
      return;
    }
    req.resume();
    req.on('end', () => {
      res.writeHead(nextStatus, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Já existe uma publicação ativa para /a.txt.');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const bridge = new CfApiRemoteBridge({
    syncRootPath: tmpDir,
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: 'tok',
    send: async () => ({}),
  });
  try {
    for (const status of [409, 423, 500]) {
      nextStatus = status;
      await assert.rejects(
        () => bridge.uploadFile(localFile),
        (err) => err && err.code === 'EUPLOADINPROGRESS' && err.httpStatus === status,
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sync-bridge handles EUPLOADINPROGRESS quietly and triggers reschedule callback', async () => {
  const logs = [];
  const rescheduled = [];
  const bridge = createFakeBridge({
    uploads: {
      uploadFile: async () => {
        throw Object.assign(new Error('Já existe uma publicação ativa'), { code: 'EUPLOADINPROGRESS' });
      },
      deleteFile: async () => {},
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'x', encSize: 0, size: 0 }),
    },
    log: (...args) => logs.push(args.join(' ')),
    onUploadInProgress: (targetPath) => rescheduled.push(targetPath),
  });

  const state = await bridge.handle({
    kind: 'change',
    path: 'C:/TeleVault/locked.bin',
    isPlaceholder: false,
    at: 10_000,
  });
  assert.equal(state, 'not-in-sync');
  assert.equal(bridge.hasPendingPath('C:/TeleVault/locked.bin'), true);
  assert.equal(isUploadInProgressError({ code: 'EUPLOADINPROGRESS' }), true);
  assert.deepEqual(rescheduled, ['C:/TeleVault/locked.bin']);
  assert.equal(logs.some((line) => line.includes('operação falhou')), false);
});
