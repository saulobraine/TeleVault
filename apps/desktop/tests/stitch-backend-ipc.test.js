'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const cryptoMod = require('../src/crypto');
const { IndexStore } = require('../src/index-store');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadPool } = require('../src/webdav/upload-pool');
const { createTracker } = require('../src/webdav/tracker');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePutState(dir, partCount, partSize = 64) {
  const fileId = crypto.randomBytes(8).toString('hex');
  const fileKey = crypto.randomBytes(32);
  const masterKey = crypto.randomBytes(32);
  const partsMeta = [];
  let totalPlain = 0;
  let totalEnc = 0;

  for (let i = 0; i < partCount; i += 1) {
    const plain = crypto.randomBytes(partSize);
    const enc = cryptoMod.encryptBlock(fileKey, plain, {
      fileId,
      partIndex: i,
      blockIndex: 0,
      plainLen: plain.length,
    });
    const partPath = path.join(dir, `part-${i}.enc`);
    fs.writeFileSync(partPath, enc);
    partsMeta.push({
      filePath: partPath,
      stream: null,
      enc: null,
      partIndex: i,
      plainSize: plain.length,
      encSize: enc.length,
    });
    totalPlain += plain.length;
    totalEnc += enc.length;
  }

  return {
    masterKey,
    state: {
      fileId,
      fileKey,
      wrappedKey: cryptoMod.wrapFileKey(masterKey, fileKey, fileId),
      startEpoch: 1,
      partSizeMib: 1,
      contentSha256: 'a'.repeat(64),
      tmpId: 'tmp-1',
      partsMeta,
      uploadedParts: [],
      ref: null,
      totalPlain,
      totalEnc,
      cur: null,
      nextPartIndex: 0,
      ends: [],
      recvAt: { manualPaused: false },
    },
  };
}

function makeDriveContext(dir, masterKey, storage) {
  const active = new Map();
  const snapshots = [];
  const uploads = new UploadPool(1, () => {});
  const index = new IndexStore(path.join(dir, 'index.json'));
  const ctx = {
    index,
    storage,
    tmpDir: dir,
    checkpointDir: path.join(dir, 'checkpoints'),
    uploads,
    active,
    hooks: {},
    log: () => {},
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    onActivity: () => {
      snapshots.push(projectVisibleActivity({ active }, null));
    },
    registerTransferControl: () => {},
    _track: (type, name, total, relPath) => createTracker(active, () => ctx.onActivity(), type, name, total, relPath),
    _untrack: (tracker) => active.delete(tracker.id),
  };
  return { ctx, snapshots };
}

test('partsState emite progresso multi-parte (pending/uploading/done) e projeta em VisibleActivityItem', async () => {
  const dir = makeTempDir('tv-parts-state-');
  try {
    const { masterKey, state } = makePutState(dir, 3, 128);
    let nextMsgId = 100;
    const storage = {
      async uploadFile(_path, _name, _cap, onProgress) {
        onProgress(0.5);
        onProgress(1);
        nextMsgId += 1;
        return { msgId: nextMsgId, size: 128 };
      },
      async deleteMessages() {},
    };
    const { ctx, snapshots } = makeDriveContext(dir, masterKey, storage);
    const isCancelled = () => false;

    await uploadEncryptedParts(ctx, '/docs/video.mp4', state, isCancelled);

    const lastWithItem = snapshots.reverse().find((list) => list.length > 0);
    assert.ok(lastWithItem, 'esperava snapshot com item ativo');
    const item = lastWithItem[0];
    assert.ok(Array.isArray(item.partsState), 'partsState deve existir em VisibleActivityItem');
    assert.equal(item.partsState.length, 3);
    assert.deepEqual(
      item.partsState.map((p) => ({ idx: p.partIndex, status: p.status, msgId: p.msgId, done: p.doneBytes })),
      [
        { idx: 0, status: 'done', msgId: 101, done: 128 },
        { idx: 1, status: 'done', msgId: 102, done: 128 },
        { idx: 2, status: 'done', msgId: 103, done: 128 },
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partsState preserva partes retomadas do UploadCheckpointStore e marca status error em falha parcial', async () => {
  const dir = makeTempDir('tv-parts-err-');
  try {
    const { masterKey, state } = makePutState(dir, 2, 128);
    const store = new UploadCheckpointStore(path.join(dir, 'checkpoints'));
    await store.save({
      v: 1,
      publicationVersion: 1,
      reqPath: '/docs/fail.bin',
      totalPlain: state.totalPlain,
      partSizeMib: state.partSizeMib,
      contentSha256: state.contentSha256,
      fileId: state.fileId,
      wrappedKey: state.wrappedKey,
      ref: null,
      parts: [{ partIndex: 0, msgId: 555, plainSize: 128, encSize: state.partsMeta[0].encSize }],
    });

    const storage = {
      async uploadFile(_path, _name, _cap, onProgress) {
        onProgress(0.25);
        throw new Error('FLOOD_WAIT_TEST');
      },
      async deleteMessages() {},
    };
    const { ctx, snapshots } = makeDriveContext(dir, masterKey, storage);
    await assert.rejects(
      () => uploadEncryptedParts(ctx, '/docs/fail.bin', state, () => false),
      /FLOOD_WAIT_TEST/,
    );

    const lastWithItem = snapshots.reverse().find((list) => list.length > 0);
    assert.ok(lastWithItem);
    const parts = lastWithItem[0].partsState;
    assert.equal(parts[0].status, 'done');
    assert.equal(parts[0].msgId, 555);
    assert.equal(parts[1].status, 'error');
    assert.match(parts[1].error || '', /FLOOD_WAIT_TEST/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IPC nvmeCacheClear e fileContextAction validam path traversal e suportam fallback rclone', async () => {
  const {
    normalizeSafeRelativePath,
    handleNvmeCacheClear,
    handleFileContextAction,
  } = require('../src/main/ipc/drive-actions');

  assert.equal(normalizeSafeRelativePath('/docs\\2026/a.txt'), 'docs/2026/a.txt');
  assert.throws(() => normalizeSafeRelativePath('../secret.txt'));
  assert.throws(() => normalizeSafeRelativePath('C:\\Windows\\System32'));
  assert.throws(() => normalizeSafeRelativePath('\\\\server\\share\\a'));
  assert.throws(() => normalizeSafeRelativePath('a\0b'));

  // 1. CFAPI mode
  const calls = [];
  const cfapiCtx = {
    engine: {
      config: { cacheSizeGB: 20, syncRootPath: 'C:\\Users\\test\\TeleVault' },
      index: { get: (key) => key === '/docs/a.txt' ? { type: 'file' } : null },
      mounter: { cacheDir: '' },
      _nativeMount: {
        running: true,
        async getCacheStats() {
          return {
            mode: 'cfapi',
            totalAllocatedBytes: 4096,
            maxCacheBytes: 20 * 1024 ** 3,
            hydratedCount: 1,
            hydratedFiles: [{ path: 'docs/a.txt', allocatedBytes: 4096, lastAccessMs: 1000, pinState: 'unpinned', inSync: true }],
          };
        },
        async clearCache() {
          calls.push('clearCache');
          return { evictedCount: 1, freedBytes: 4096 };
        },
        async performFileAction(action, relPath) {
          calls.push(`${action}:${relPath}`);
          return { ok: true, action, path: relPath };
        },
      },
      async sincronizar() { calls.push('sync'); return { ok: true }; },
      async verificarIntegridade(opts) { calls.push(`verify:${opts.scopePath}`); return { ok: true }; },
      async limparPrevias() { calls.push('limparPrevias'); },
    },
    driveOpener: {
      async openDriveItemInExplorer(rel) { calls.push(`open:${rel}`); return { ok: true }; },
    },
    bootstrap: {
      getCfApiRuntime() {
        return { async syncDriveScope(rel) { calls.push(`syncScope:${rel}`); return { ok: true, action: 'syncFolder', path: rel, directions: [] }; } };
      },
    },
  };

  const cleared = await handleNvmeCacheClear(cfapiCtx);
  assert.equal(cleared.evictedCount, 1);

  await handleFileContextAction(cfapiCtx, { action: 'pin', path: 'docs/a.txt' });
  await handleFileContextAction(cfapiCtx, { action: 'dehydrate', path: 'docs/a.txt' });
  await handleFileContextAction(cfapiCtx, { action: 'openInExplorer', path: 'docs/a.txt' });
  await handleFileContextAction(cfapiCtx, { action: 'syncFolder', path: 'docs' });
  await handleFileContextAction(cfapiCtx, { action: 'verifyHash', path: 'docs/a.txt' });

  assert.ok(calls.includes('pin:docs/a.txt'));
  assert.ok(calls.includes('dehydrate:docs/a.txt'));
  assert.ok(calls.includes('open:docs/a.txt'));
  assert.ok(calls.includes('syncScope:docs'), 'syncFolder must dispatch the selected path to the scoped job service');
  assert.ok(calls.includes('verify:/docs/a.txt'), 'verifyHash must use the selected item path');
  assert.ok(!calls.includes('sync'), 'syncFolder must never fall back to a global sync');

  // Path traversal rejected in fileContextAction
  await assert.rejects(
    () => handleFileContextAction(cfapiCtx, { action: 'pin', path: '../../etc/passwd' }),
  );

  // 2. rclone fallback
  const rcloneCtx = {
    engine: {
      config: { cacheSizeGB: 10 },
      mounter: { cacheDir: '' },
      _nativeMount: null,
      async limparPrevias() { calls.push('rcloneClear'); },
    },
    driveOpener: { async openDriveFolder() { return { ok: true }; } },
  };
  const rcloneCleared = await handleNvmeCacheClear(rcloneCtx);
  assert.equal(rcloneCleared.mode, 'rclone');
  assert.ok(calls.includes('rcloneClear'));
});

test('openInExplorer propaga falha do opener em vez de informar sucesso falso', async () => {
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const ctx = {
    engine: { index: { get: () => ({ type: 'dir' }) } },
    driveOpener: {
      async openDriveItemInExplorer() { return { ok: false, error: 'Item indisponivel.' }; },
    },
  };
  await assert.rejects(
    () => handleFileContextAction(ctx, { action: 'openInExplorer', path: 'docs' }),
    /Item indisponivel/,
  );
});

test('deleteItem usa DELETE autenticado e so confirma apos resposta 2xx', async () => {
  const http = require('node:http');
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const node = { path: '/docs/a b.txt', type: 'file' };
  const index = {
    get: (key) => key === node.path ? node : null,
    allNodes: () => [node],
  };
  try {
    const result = await handleFileContextAction({
      engine: {
        index,
        server: { port, token: 'secret-token' },
        state: () => ({ mounted: { mode: 'rclone' } }),
        vaultStatus: () => 'desbloqueado',
      },
    }, { action: 'deleteItem', path: 'docs/a b.txt' });
    assert.equal(result.ok, true);
    assert.equal(result.deletedCount, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'DELETE');
    assert.equal(requests[0].authorization, 'Bearer secret-token');
    assert.equal(requests[0].url, '/docs/a%20b.txt');
    assert.equal(index.get(node.path), node, 'IPC must not remove the index optimistically');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('deleteItem preserva o indice quando o DriveServer rejeita a exclusao', async () => {
  const http = require('node:http');
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const server = http.createServer((_req, res) => { res.writeHead(503); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const node = { path: '/docs/a.txt', type: 'file' };
  const index = { get: () => node, allNodes: () => [node] };
  try {
    await assert.rejects(() => handleFileContextAction({
      engine: {
        index, server: { port, token: 'token' },
        state: () => ({ mounted: { mode: 'rclone' } }),
        vaultStatus: () => 'desbloqueado',
      },
    }, { action: 'deleteItem', path: 'docs/a.txt' }), /HTTP 503/);
    assert.equal(index.get('/docs/a.txt'), node);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('deleteItem em CFAPI delega exclusao remota e reconciliacao ao runtime', async () => {
  const http = require('node:http');
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(req.method); res.writeHead(204); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const node = { path: '/docs', type: 'dir' };
  const index = { get: () => node, allNodes: () => [node] };
  const calls = [];
  try {
    const result = await handleFileContextAction({
      engine: {
        index, server: { port, token: 'token' },
        state: () => ({ mounted: { mode: 'cfapi' } }),
        vaultStatus: () => 'desbloqueado',
      },
      bootstrap: {
        getCfApiRuntime: () => ({
          async deleteDriveItem(relPath, deleteRemote) {
            calls.push('runtime:' + relPath);
            await deleteRemote();
            calls.push('reconciled');
            return { ok: true, action: 'deleteItem', path: relPath, itemType: 'dir', deletedCount: 1, retainedLocalCount: 0 };
          },
        }),
      },
    }, { action: 'deleteItem', path: 'docs' });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ['runtime:docs', 'reconciled']);
    assert.deepEqual(requests, ['DELETE']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('deleteItem em pasta envia um unico DELETE e contabiliza toda a subarvore', async () => {
  const http = require('node:http');
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(req.url); res.writeHead(204); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const nodes = [
    { path: '/docs', type: 'dir' },
    { path: '/docs/a.txt', type: 'file' },
    { path: '/docs/sub', type: 'dir' },
    { path: '/docs/sub/b.txt', type: 'file' },
  ];
  try {
    const result = await handleFileContextAction({
      engine: {
        index: { get: (key) => nodes.find((node) => node.path === key), allNodes: () => nodes },
        server: { port, token: '' },
        state: () => ({ mounted: { mode: 'rclone' } }),
        vaultStatus: () => 'desbloqueado',
      },
    }, { action: 'deleteItem', path: 'docs' });
    assert.equal(result.itemType, 'dir');
    assert.equal(result.deletedCount, 4);
    assert.deepEqual(requests, ['/docs']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('verifyHash preserva o resultado de integridade com falhas em vez de mascarar como sucesso', async () => {
  const { handleFileContextAction } = require('../src/main/ipc/drive-actions');
  const result = await handleFileContextAction({
    engine: {
      index: { get: () => ({ type: 'file' }) },
      async verificarIntegridade(opts) {
        assert.equal(opts.scopePath, '/docs/a.txt');
        return { ok: false, checkedFiles: 1, errors: [{ path: '/docs/a.txt', reason: 'bad hash' }] };
      },
    },
  }, { action: 'verifyHash', path: 'docs/a.txt' });
  assert.equal(result.ok, false);
  assert.equal(result.itemType, 'file');
  assert.equal(result.result.checkedFiles, 1);
  assert.match(result.error, /bad hash/);
});
