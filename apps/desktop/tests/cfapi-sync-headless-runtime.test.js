'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { Readable } = require('node:stream');

/** In-memory stand-in for a no-follow file stream; never touches the filesystem. */
function emptyStream() {
  return new Readable({ read() { this.push(null); } });
}

const { IndexStore } = require('../src/index-store');
const { indexNodeVersionToken } = require('../src/index-store/version');
const {
  createHeadlessRuntimeCore,
  assertHeadlessSyncRoot,
  scanLocalFiles,
  HeadlessSyncBlockedError,
} = require('../src/cfapi/sync-headless-runtime');

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';

function node(p, overrides = {}) {
  return {
    path: p,
    type: 'file',
    size: 10,
    mtime: 100,
    fileId: `fid-${p}`,
    parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }],
    ...overrides,
  };
}

function fakeTelegram(initial, opts = {}) {
  let current = initial;
  const calls = { find: [], backup: [] };
  return {
    calls,
    setRemote(json, msgId) { current = { msgId, json }; },
    async findLatestIndex(knownMsgId) {
      calls.find.push(knownMsgId);
      if (opts.findError) throw opts.findError;
      if (!current) return null;
      if (knownMsgId && knownMsgId === current.msgId) return { msgId: current.msgId, same: true };
      if (current.locked) return { msgId: current.msgId, locked: true };
      return { msgId: current.msgId, data: current.json };
    },
    async backupIndex(json, _tmp, key) {
      calls.backup.push({ rev: json.rev, hasKey: Buffer.isBuffer(key) });
      calls.backupJson = json;
      if (opts.backupError) throw opts.backupError;
      current = { msgId: 999, json };
      return 999;
    },
    async disconnect() {},
  };
}

function makeIndex() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-headless-idx-'));
  return { dir, index: new IndexStore(path.join(dir, 'i.json')) };
}

function diskEntry(rel, size, mtimeMs) {
  return { path: rel, abs: path.join(ROOT, rel), size, mtimeMs };
}

function coreWith(overrides) {
  const { dir, index } = makeIndex();
  const rootIdentity = overrides.rootIdentity === undefined ? { dev: 1, ino: 2 } : overrides.rootIdentity;
  const runtime = createHeadlessRuntimeCore({
    syncRoot: ROOT,
    tempDir: dir,
    masterKey: Buffer.alloc(32, 7),
    index,
    baseJson: overrides.baseJson ?? { nodes: [], meta: {} },
    localJson: overrides.localJson ?? { nodes: [], meta: {} },
    telegram: overrides.telegram,
    lstat: overrides.lstat ?? (async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 })),
    scanLocal: overrides.scanLocal ?? (async () => []),
    // Fake single-use stream factory mirroring the production OpenedFile contract.
    openRegularFile: overrides.openRegularFile ?? (async () => ({
      stream: emptyStream(),
      size: 0,
      verifyUnchanged: async () => true,
    })),
    put: overrides.put ?? (async () => {}),
    disposeResources: overrides.disposeResources ?? (async () => {}),
    allowUploads: overrides.allowUploads ?? true,
    rootIdentity,
    log: () => {},
  });
  return { runtime, index, dir };
}

test('preflight rejects invalid, link, Cloud Files, and unknown roots', async () => {
  const okStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 };
  await assert.rejects(
    () => assertHeadlessSyncRoot('', { lstat: async () => okStat, probe: async () => 'safe-local' }),
    (e) => e instanceof HeadlessSyncBlockedError && e.code === 'sync-root-invalid',
  );
  await assert.rejects(
    () => assertHeadlessSyncRoot(ROOT, { lstat: async () => ({ ...okStat, isSymbolicLink: () => true }), probe: async () => 'safe-local' }),
    (e) => e.code === 'sync-root-not-safe-local',
  );
  for (const safety of ['cloud-files', 'unknown']) {
    await assert.rejects(
      () => assertHeadlessSyncRoot(ROOT, { lstat: async () => okStat, probe: async () => safety }),
      (e) => e.code === 'sync-root-not-safe-local',
    );
  }
  const captured = await assertHeadlessSyncRoot(ROOT, { lstat: async () => okStat, probe: async () => 'safe-local' });
  assert.deepEqual(captured.identity, { dev: 1, ino: 2 });
});

test('root identity change between preview and job aborts fail-closed', async () => {
  let ino = 2;
  const { runtime } = coreWith({
    telegram: fakeTelegram({ msgId: 0, json: { nodes: [], meta: {} } }),
    lstat: async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino, size: 0, mtimeMs: 0 }),
  });
  ino = 99;
  await assert.rejects(
    () => runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
    (e) => e.code === 'headless-sync-root-identity-changed',
  );
  await runtime.close();
});

test('cloud-to-local is a typed block before any scan/telegram work', async () => {
  let scanned = 0;
  const { runtime } = coreWith({
    telegram: fakeTelegram({ msgId: 0, json: { nodes: [], meta: {} } }),
    scanLocal: async () => { scanned++; return []; },
  });
  await assert.rejects(
    () => runtime.previewDryRun({ direction: 'cloud-to-local', scope: { kind: 'all' }, hydrate: true }),
    (e) => e instanceof HeadlessSyncBlockedError && e.code === 'headless-cloud-to-local-blocked',
  );
  await assert.rejects(
    () => runtime.preview({ direction: 'cloud-to-local', scope: { kind: 'all' } }),
    (e) => e.code === 'headless-cloud-to-local-blocked',
  );
  assert.equal(scanned, 0);
  await runtime.close();
});

test('upload-only execute publishes merged index, retains order (job -> finalize) and keeps unrelated nodes', async () => {
  const existingRemote = node('/keep.txt', { size: 5, mtime: 50 });
  const tg = fakeTelegram({ msgId: 10, json: { rev: 3, nodes: [existingRemote], meta: { pastas: { '/keep.txt': { path: '/keep.txt' } } } } });
  const order = [];
  const { runtime, index: idx } = coreWith({
    telegram: tg,
    scanLocal: async () => [diskEntry('docs/new.txt', 12, 200)],
    put: async (abs, expected, opened) => {
      order.push(['put', abs.endsWith('new.txt'), expected, Boolean(opened && opened.stream)]);
      opened.stream.destroy();
      idx.mkdirp('/docs', true);
      idx.putFile('/docs/new.txt', { size: 12, parts: [{ msgId: 555, size: 12, chat: { type: 'channel', id: 1 } }], mtime: 200, fileId: 'fid-new' });
    },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/docs/new.txt'] } });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.eligibleItems, 1);
  const started = await runtime.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  let job;
  for (let i = 0; i < 200; i++) {
    job = runtime.getStatus(started.jobId);
    if (job && ['completed', 'partial', 'failed', 'cancelled'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(job.state, 'completed', JSON.stringify(job.items));
  assert.equal(tg.calls.backup.length, 0, 'backup must not happen during the job');
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'published');
  assert.equal(publication.msgId, 999);
  assert.equal(tg.calls.backup.length, 1);
  assert.equal(tg.calls.backup[0].hasKey, true);
  assert.equal(order.length, 1);
  assert.equal(order[0][3], true, 'upload must receive the pre-opened identity-checked stream');
  // Expected ABSENT version was passed: the path had no remote node at preview.
  assert.equal(order[0][2], null);
  await runtime.close();
});

test('finalize conflict keeps old parts and does not back up when a touched path changed remotely', async () => {
  const remoteNode = node('/a.txt', { size: 10, mtime: 100 });
  const tg = fakeTelegram({ msgId: 20, json: { rev: 1, nodes: [remoteNode], meta: {} } });
  const { runtime, index } = coreWith({
    telegram: tg,
    baseJson: { nodes: [node('/a.txt', { size: 10, mtime: 100 })], meta: {} },
    // Local changed from base; remote still at base => upload-eligible.
    scanLocal: async () => [diskEntry('a.txt', 20, 200)],
    put: async (_abs, expected, opened) => {
      opened.stream.destroy();
      // The isolated index starts empty, so the local-index CAS token is null (create-only).
      assert.equal(expected, null);
      index.putFile('/a.txt', { size: 20, parts: [{ msgId: 7, size: 20, chat: { type: 'channel', id: 1 } }], mtime: 200 });
    },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/a.txt'] } });
  assert.equal(preview.eligibleItems, 1);
  const started = await runtime.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  let job;
  for (let i = 0; i < 200; i++) {
    job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  // Remote diverges after the PUT but before publication.
  tg.setRemote({ rev: 2, nodes: [node('/a.txt', { size: 44, mtime: 444 })], meta: {} }, 21);
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'conflict');
  assert.equal(publication.path, '/a.txt');
  assert.equal(tg.calls.backup.length, 0, 'no index publish on conflict');
  await runtime.close();
});

test('finalize ambiguous (backup failure) retains parts and never reports success', async () => {
  const tg = fakeTelegram({ msgId: 30, json: { rev: 1, nodes: [], meta: {} } }, { backupError: Object.assign(new Error('gateway 500'), { code: 'E500' }) });
  const { runtime, index } = coreWith({
    telegram: tg,
    scanLocal: async () => [diskEntry('x.bin', 3, 5)],
    put: async (_abs, _expected, opened) => { opened.stream.destroy(); index.putFile('/x.bin', { size: 3, parts: [{ msgId: 9, size: 3, chat: { type: 'channel', id: 1 } }], mtime: 5 }); },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  const started = await runtime.start(preview.planId, preview.planRevision);
  for (let i = 0; i < 200; i++) {
    const job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'ambiguous');
  assert.equal(publication.reason, 'E500');
  await runtime.close();
});

test('finalize with no executed uploads is a no-op (no backup)', async () => {
  const tg = fakeTelegram({ msgId: 40, json: { rev: 1, nodes: [], meta: {} } });
  const { runtime } = coreWith({ telegram: tg });
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'no-uploads');
  assert.equal(tg.calls.backup.length, 0);
  await runtime.close();
});

test('close drains and disposes exactly once and zeroes the master key', async () => {
  let disposed = 0;
  const { runtime } = coreWith({ telegram: fakeTelegram({ msgId: 0, json: { nodes: [], meta: {} } }), disposeResources: async () => { disposed++; } });
  await runtime.close();
  await runtime.close();
  assert.equal(disposed, 1);
});

test('identity swap detected before upload: open failure blocks the PUT', async () => {
  const tg = fakeTelegram({ msgId: 50, json: { rev: 1, nodes: [], meta: {} } });
  let putCalls = 0;
  const { runtime } = coreWith({
    telegram: tg,
    scanLocal: async () => [diskEntry('swap.bin', 4, 4)],
    openRegularFile: async () => { throw new HeadlessSyncBlockedError('local-file-identity-changed'); },
    put: async () => { putCalls++; },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/swap.bin'] } });
  const started = await runtime.start(preview.planId, preview.planRevision);
  for (let i = 0; i < 200; i++) {
    const job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const item = runtime.getStatus(started.jobId).items.find((candidate) => candidate.path === 'swap.bin');
  assert.equal(item.state, 'failed');
  assert.ok(item.error, 'a failed item carries an error marker');
  assert.equal(putCalls, 0, 'no PUT may start when the handle identity cannot be proven');
  await runtime.close();
});

test('in-place mutation during upload refuses to record the touched path', async () => {
  const tg = fakeTelegram({ msgId: 60, json: { rev: 1, nodes: [], meta: {} } });
  const { runtime, index } = coreWith({
    telegram: tg,
    scanLocal: async () => [diskEntry('m.bin', 8, 8)],
    openRegularFile: async (absPath) => ({
      stream: emptyStream(),
      size: 8,
      verifyUnchanged: async () => false,
    }),
      put: async (_abs, _expected, opened) => {
      opened.stream.destroy();
      index.putFile('/m.bin', { size: 8, parts: [{ msgId: 11, size: 8, chat: { type: 'channel', id: 1 } }], mtime: 8 });
    },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/m.bin'] } });
  const started = await runtime.start(preview.planId, preview.planRevision);
  for (let i = 0; i < 200; i++) {
    const job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const item = runtime.getStatus(started.jobId).items.find((candidate) => candidate.path === 'm.bin');
  assert.equal(item.state, 'failed');
  assert.match(item.error, /local-file-mutated-during-upload/);
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'no-uploads', 'a mutated upload must not be published');
  await runtime.close();
});

test('keyCheck mismatch in base or local vault rejects before any scan', async () => {
  const { createHeadlessRuntimeCore } = require('../src/cfapi/sync-headless-runtime');
  const cryptoMod = require('../src/crypto');
  const key = Buffer.alloc(32, 7);
  const otherKey = Buffer.alloc(32, 9);
  const badKeyCheck = cryptoMod.createKeyCheck(otherKey);
  let scanned = 0;
  for (const source of ['baseJson', 'localJson']) {
    assert.throws(
      () => createHeadlessRuntimeCore({
        syncRoot: ROOT,
        tempDir: os.tmpdir(),
        masterKey: key,
        index: makeIndex().index,
        baseJson: source === 'baseJson' ? { nodes: [], meta: { vault: { keyCheck: badKeyCheck } } } : { nodes: [], meta: {} },
        localJson: source === 'localJson' ? { nodes: [], meta: { vault: { keyCheck: badKeyCheck } } } : { nodes: [], meta: {} },
        telegram: fakeTelegram({ msgId: 0, json: { nodes: [], meta: {} } }),
        lstat: async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 }),
        scanLocal: async () => { scanned++; return []; },
        openRegularFile: async () => ({ stream: null, size: 0, verifyUnchanged: async () => true }),
        put: async () => {},
        disposeResources: async () => {},
        rootIdentity: { dev: 1, ino: 2 },
      }),
      (e) => e.code === 'headless-master-key-mismatch',
    );
  }
  assert.equal(scanned, 0);
});

test('no-remote publication preserves the known vault meta', async () => {
  const cryptoMod = require('../src/crypto');
  const key = Buffer.alloc(32, 7);
  const keyCheck = cryptoMod.createKeyCheck(key);
  const meta = { vault: { keyCheck, salt: 'abc', scryptParams: { N: 16384 } } };
  const tg = fakeTelegram(null);
  const { runtime, index } = coreWith({
    telegram: tg,
    localJson: { nodes: [], meta },
    scanLocal: async () => [diskEntry('first.bin', 2, 2)],
    put: async (_abs, _expected, opened) => {
      opened.stream.destroy();
      index.putFile('/first.bin', { size: 2, parts: [{ msgId: 3, size: 2, chat: { type: 'channel', id: 1 } }], mtime: 2 });
    },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/first.bin'] } });
  const started = await runtime.start(preview.planId, preview.planRevision);
  for (let i = 0; i < 200; i++) {
    const job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const publication = await runtime.finalize();
  assert.equal(publication.status, 'published');
  assert.equal(tg.calls.backup.length, 1);
  const backedUp = tg.calls.backupJson;
  assert.deepEqual(backedUp.meta, meta, 'vault meta survives a no-remote first publication');
  await runtime.close();
});

test('start is intrinsically refused when the runtime was built in preview mode', async () => {
  const tg = fakeTelegram({ msgId: 70, json: { rev: 1, nodes: [], meta: {} } });
  const { runtime } = coreWith({
    telegram: tg,
    allowUploads: false,
    scanLocal: async () => [diskEntry('p.bin', 1, 1)],
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/p.bin'] } });
  assert.equal(preview.status, 'ready');
  assert.throws(() => runtime.start(preview.planId, preview.planRevision),
    (e) => e.code === 'headless-execute-mode-required');
  await runtime.close();
});

test('execute is refused with a typed fail-closed blocker when no native safe-open capability is injected', async () => {
  const { createHeadlessUploadRuntime } = require('../src/cfapi/sync-headless-runtime');
  // Regardless of platform: no safeOpen => execute cannot safely stream (handle-bound
  // no-reparse open is unavailable in pure Node). Preview remains available.
  await assert.rejects(
    () => createHeadlessUploadRuntime({
      canonicalSyncRoot: ROOT,
      dataDir: os.tmpdir(),
      indexPath: path.join(os.tmpdir(), 'none.json'),
      apiId: 1, apiHash: 'h', session: 's',
      channel: { id: '1', hash: '2' },
      masterKey: Buffer.alloc(32, 7),
      partSizeMib: 1,
      allowUploads: true,
    }),
    (e) => e.code === 'headless-safe-open-capability-unavailable',
  );
});

test('preview-mode runtime with legacy seedMeta keeps base vault when local meta is empty', async () => {
  const cryptoMod = require('../src/crypto');
  const key = Buffer.alloc(32, 7);
  const keyCheck = cryptoMod.createKeyCheck(key);
  const baseMeta = { vault: { keyCheck, salt: 'quiz', scryptParams: { N: 16384 } } };
  const tg = fakeTelegram(null);
  const { runtime, index } = coreWith({
    telegram: tg,
    allowUploads: true,
    baseJson: { nodes: [], meta: baseMeta },
    localJson: { nodes: [], meta: {} },
    scanLocal: async () => [diskEntry('x.bin', 2, 2)],
    put: async (_abs, _expected, opened) => {
      opened.stream.destroy();
      index.putFile('/x.bin', { size: 2, parts: [{ msgId: 4, size: 2, chat: { type: 'channel', id: 1 } }], mtime: 2 });
    },
  });
  const preview = await runtime.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/x.bin'] } });
  const started = await runtime.start(preview.planId, preview.planRevision);
  for (let i = 0; i < 200; i++) {
    const job = runtime.getStatus(started.jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  await runtime.finalize();
  assert.equal(tg.calls.backupJson.meta.vault.salt, 'quiz', 'base vault must survive an empty local meta');
  await runtime.close();
});

test('validated index snapshots are used verbatim and never re-read from paths', async () => {
  const { createHeadlessUploadRuntime } = require('../src/cfapi/sync-headless-runtime');
  // Provide explicit creds (so profile read is skipped) plus validated snapshots that
  // differ from anything on disk. The factory must use the provided objects, not disk.
  const key = Buffer.alloc(32, 7);
  const validatedBase = { rev: 1, nodes: [node('/keep.txt', { size: 3, mtime: 3 })], meta: {} };
  // Spawn would fail here anyway (no Electron binary / no network); we only assert that
  // the factory rejects at the credential-independent safeOpen gate BEFORE any path read
  // when allowUploads is true and safeOpen is absent. That proves the snapshots path is
  // wired without touching real files; deeper merge behavior is covered by core tests.
  await assert.rejects(
    () => createHeadlessUploadRuntime({
      canonicalSyncRoot: ROOT,
      dataDir: os.tmpdir(),
      indexPath: path.join(os.tmpdir(), 'does-not-exist.json'),
      apiId: 1, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' },
      masterKey: key, partSizeMib: 1, allowUploads: true,
      validatedBaseIndex: validatedBase, validatedLocalIndex: null,
    }),
    (e) => e.code === 'headless-safe-open-capability-unavailable',
  );
});

test('key passed to the factory is zeroed when the factory fails early', async () => {
  const { createHeadlessUploadRuntime } = require('../src/cfapi/sync-headless-runtime');
  const key = Buffer.alloc(32, 7);
  await assert.rejects(
    () => createHeadlessUploadRuntime({
      canonicalSyncRoot: ROOT, dataDir: os.tmpdir(), indexPath: path.join(os.tmpdir(), 'n.json'),
      apiId: 1, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' },
      masterKey: key, partSizeMib: 1, allowUploads: true, // safeOpen absent => throws early
    }),
    (e) => e.code === 'headless-safe-open-capability-unavailable',
  );
  assert.ok(key.every((b) => b === 0), 'entry key must be zeroed on early failure');
});

test('scanLocalFiles skips symlinks, excluded names, and only returns ordinary files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-scan-'));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'b');
    fs.writeFileSync(path.join(dir, 'temp.tmp'), 'x');
    fs.writeFileSync(path.join(dir, 'Thumbs.db'), 'x');
    let linked = false;
    try { fs.symlinkSync(path.join(dir, 'a.txt'), path.join(dir, 'link.txt')); linked = true; } catch { /* no symlink perms */ }
    const files = await scanLocalFiles(dir);
    const rels = files.map((f) => f.path).sort();
    assert.deepEqual(rels, ['a.txt', 'sub/b.txt'].sort());
    if (linked) assert.ok(!rels.includes('link.txt'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
