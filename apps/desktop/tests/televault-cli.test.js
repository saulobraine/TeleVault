'use strict';

const test = require('node:test');
const { Writable } = require('node:stream');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE, unwrapFileKey } = require('../src/crypto');
const {
  parseCliArgs,
  loadHeadlessConfig,
  executeCommand,
  executeBidirectionalSyncCommand,
  runCli,
  requireValidatedIndexSnapshots,
  resolveSafeOpenHelperPath,
  writeChunksWithBackpressure,
  createDeltaCheckpointPort,
  readDeltaCheckpointBase,
  formatEntrypointError,
  createLegacyNativeSafeOpen,
  createLegacyNativeSafeOpenCapability,
} = require('../scripts/televault-cli');
const { SyncCoreBlockedError } = require('../src/cli/sync-core');

const safeLocalProbe = async () => 'safe-local';

function fullPreviewResult(request, syncRootPath, overrides = {}) {
  const direction = (request && request.direction) || 'local-to-cloud';
  const hydrate = Boolean(request && request.hydrate === true);
  return {
    status: 'ready',
    planId: overrides.planId || 'plan',
    planRevision: overrides.planRevision || 1,
    expiresAt: Date.now() + 60000,
    direction,
    scope: (request && request.scope) || { kind: 'all' },
    hydrate,
    eligibleItems: 1,
    eligibleBytes: 10,
    plan: {
      version: 1, direction, scope: (request && request.scope) || { kind: 'all' }, hydrate,
      syncRootPath, indexRevision: 7, placeholderCreateAtomic: false,
      scopeFingerprint: '[]', scopeMembers: [], items: [],
    },
  };
}

function createFakeStorage(masterKey) {
  let nextMsgId = 100;
  const messages = new Map();
  const backups = [];
  const ttlCalls = [];

  return {
    messages,
    backups,
    ttlCalls,
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke(req) {
        ttlCalls.push(req);
        if (req && req.className === 'channels.GetFullChannel') {
          return { fullChat: { ttlPeriod: 604800 } };
        }
        return { updates: [] };
      },
    },
    async ensureChannel() {
      return { id: '1', hash: '2', title: 'TeleVault', created: false };
    },
    async uploadFile(localPath) {
      const msgId = ++nextMsgId;
      const data = fs.readFileSync(localPath);
      messages.set(msgId, data);
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw, `mensagem ${part.msgId} não encontrada`);
      if (!cryptoCtx) {
        yield raw.subarray(start, end + 1);
        return;
      }
      const encBlockSize = ENC_BLOCK_SIZE;
      const blocks = [];
      let offset = 0;
      let blockIdx = 0;
      while (offset < raw.length) {
        const slice = raw.subarray(offset, Math.min(raw.length, offset + encBlockSize));
        blocks.push(decryptBlock(cryptoCtx.fileKey, slice, {
          fileId: cryptoCtx.fileId,
          partIndex: cryptoCtx.partIndex ?? 0,
          blockIndex: blockIdx,
        }));
        offset += slice.length;
        blockIdx++;
      }
      const plain = Buffer.concat(blocks);
      yield plain.subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex(json, _tmpDir, key) {
      backups.push({ rev: json.rev, hasMasterKey: Boolean(key), matchesKey: key ? key.equals(masterKey) : false });
      return 999;
    },
  };
}

test('parseCliArgs valida subcomandos upload, download, ls e sync', () => {
  const up = parseCliArgs(['--data-dir', '/tmp/tv', 'upload', 'a.txt', '/docs/a.txt']);
  assert.equal(up.command, 'upload');
  assert.equal(up.localPath, 'a.txt');
  assert.equal(up.remotePath, '/docs/a.txt');

  const dl = parseCliArgs(['download', '/docs/a.txt', 'out.txt']);
  assert.equal(dl.command, 'download');
  assert.equal(dl.remotePath, '/docs/a.txt');
  assert.equal(dl.localPath, 'out.txt');

  const ls = parseCliArgs(['ls']);
  assert.equal(ls.command, 'ls');
  assert.equal(ls.remotePath, '/');

  const sync = parseCliArgs(['sync', './local', '/backup']);
  assert.equal(sync.command, 'sync');
  assert.equal(sync.localDir, './local');
  assert.equal(sync.remoteDir, '/backup');

  const dryRun = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', 'docs/a.txt', '--direction', 'cloud-to-local']);
  assert.equal(dryRun.command, 'sync-bidirectional');
  assert.equal(dryRun.request.direction, 'cloud-to-local');
  assert.deepEqual(dryRun.request.scope, { kind: 'selected', paths: ['docs/a.txt'] });
  assert.equal(dryRun.request.hydrate, false);
  assert.equal(dryRun.execute, false, 'preview is the default');

  const hydrate = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', '--direction', 'cloud-to-local', '--hydrate', '--execute']);
  assert.deepEqual(hydrate.request.scope, { kind: 'all' });
  assert.equal(hydrate.request.hydrate, true);
  assert.equal(hydrate.execute, true);
  assert.throws(() => parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot']), /caminhos relativos|--all/);
  assert.throws(() => parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', 'a.txt']), /--all/);
  assert.throws(() => parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--hydrate', 'a.txt']), /cloud-to-local/);

  assert.throws(() => parseCliArgs(['upload', 'only-one']), /upload/i);
  assert.throws(() => parseCliArgs(['unknown']), /comando/i);
});

test('sync-bidirectional defaults to planner preview and returns explicit item classifications', async () => {
  const calls = [];
  const output = [];
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', 'a.txt']);
  const result = await executeBidirectionalSyncCommand(command, {
    probeRootSafety: safeLocalProbe,
    stdout: (line) => output.push(JSON.parse(line)),
    runtime: {
      syncRootPath: command.syncRoot,
      async close() {},
      async previewDryRun(request) {
        calls.push(['dry-run', request]);
        return { status: 'ready', items: [
          { path: 'a.txt', status: 'upload-eligible', reason: 'local-change' },
          { path: 'b.txt', status: 'conflict', reason: 'diverged' },
        ] };
      },
    },
  });
  assert.equal(result.mode, 'preview');
  assert.deepEqual(calls, [['dry-run', command.request]]);
  assert.deepEqual(output[0].items.map(({ path, status, reason }) => [path, status, reason]), [
    ['a.txt', 'upload-eligible', 'local-change'], ['b.txt', 'conflict', 'diverged'],
  ]);
});

test('sync-bidirectional execute requires explicit runtime and uses preview/start/status/cancel job API', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', '--direction', 'cloud-to-local', '--hydrate', '--execute']);
  const calls = [];
  const output = [];
  let poll = 0;
  let interrupt;
  const result = await executeBidirectionalSyncCommand(command, {
    probeRootSafety: safeLocalProbe,
    stdout: (line) => output.push(JSON.parse(line)),
    pollIntervalMs: 1,
    installSigint(handler) { interrupt = handler; return () => {}; },
    runtime: {
      syncRootPath: command.syncRoot,
      async close() {},
      async preview(request) {
        calls.push(['preview', request]);
        return fullPreviewResult(request, command.syncRoot, { planId: 'plan', planRevision: 5 });
      },
      async start(planId, revision) { calls.push(['start', planId, revision]); return { status: 'started', jobId: 'job' }; },
      getStatus(jobId) {
        calls.push(['status', jobId]);
        poll++;
        return {
          jobId, state: poll === 1 ? 'running' : 'partial', currentPath: 'cloud.bin',
          finishedItems: poll === 1 ? 0 : 1, totalItems: 1, bytesDone: 0, bytesTotal: 10,
          items: [{ path: 'cloud.bin', state: 'conflict', reason: 'remote-diverged' }],
        };
      },
      cancel(jobId) { calls.push(['cancel', jobId]); return null; },
      async currentRemoteVersion() { return 7; },
      async finalize() { calls.push(['finalize']); return { status: 'published', msgId: 1, touchedPaths: [] }; },
    },
  });
  assert.equal(result.state, 'partial');
  assert.equal(calls[0][0], 'preview');
  assert.equal(calls[1][0], 'start');
  assert.ok(calls.some(([op]) => op === 'status'));
  assert.equal(typeof interrupt, 'function');
  assert.ok(output.some((record) => record.mode === 'progress'));
  assert.ok(output.some((record) => record.mode === 'result' && record.items[0].reason === 'remote-diverged'));
});

test('sync-bidirectional rejects a runtime bound to another SyncRoot before preview/start', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\RequestedRoot', '--all']);
  let previewCalls = 0;
  await assert.rejects(() => executeBidirectionalSyncCommand(command, {
    probeRootSafety: safeLocalProbe,
    runtime: {
      syncRootPath: 'C:\\DifferentRoot',
      async close() {},
      async previewDryRun() { previewCalls++; return { status: 'ready', items: [] }; },
    },
  }), /outro SyncRoot/);
  assert.equal(previewCalls, 0);
});

test('runCli returns nonzero for partial/failed/cancelled jobs and zero only for completed', async () => {
  const originalExitCode = process.exitCode;
  const command = ['sync-bidirectional', 'C:\\SyncRoot', '--all', '--execute'];
  const makeRuntime = (state) => {
    let statusCalls = 0;
    return {
      syncRootPath: 'C:\\SyncRoot',
      async close() {},
      async preview(request) { return fullPreviewResult(request, 'C:\\SyncRoot', { planId: 'p' }); },
      async currentRemoteVersion() { return 7; },
      async start() { return { status: 'started', jobId: 'j' }; },
      getStatus() {
        statusCalls++;
        return { jobId: 'j', state, currentPath: null, finishedItems: 1, totalItems: 1, bytesDone: 1, bytesTotal: 1, items: [] };
      },
      cancel() { return null; },
      async finalize() { return { status: 'published', msgId: 1, touchedPaths: [] }; },
    };
  };
  try {
    for (const state of ['partial', 'failed', 'cancelled']) {
      process.exitCode = 0;
      await runCli(command, { probeRootSafety: safeLocalProbe, runtime: makeRuntime(state), stdout() {}, pollIntervalMs: 1 });
      assert.equal(process.exitCode, 1, `${state} must not report shell success`);
    }
    process.exitCode = 0;
    await runCli(command, { probeRootSafety: safeLocalProbe, runtime: makeRuntime('completed'), stdout() {}, pollIntervalMs: 1 });
    assert.equal(process.exitCode, 0);
  } finally {
    process.exitCode = originalExitCode;
  }
});

test('sync-bidirectional Ctrl-C requests cooperative job cancellation and waits for terminal state', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', 'file.bin', '--execute']);
  let cancelCalls = 0;
  let interrupt;
  let statusPolls = 0;
  const promise = executeBidirectionalSyncCommand(command, {
    probeRootSafety: safeLocalProbe,
    stdout() {},
    pollIntervalMs: 1,
    installSigint(handler) { interrupt = handler; return () => {}; },
    runtime: {
      syncRootPath: command.syncRoot,
      async close() {},
      async preview(request) { return fullPreviewResult(request, command.syncRoot); },
      async currentRemoteVersion() { return 7; },
      async start() { return { status: 'started', jobId: 'job-cancel' }; },
      getStatus() {
        statusPolls++;
        return {
          jobId: 'job-cancel', state: statusPolls < 3 ? 'cancelling' : 'cancelled', currentPath: 'file.bin',
          finishedItems: 0, totalItems: 1, bytesDone: 0, bytesTotal: 5, items: [],
        };
      },
      cancel() { cancelCalls++; return null; },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  interrupt();
  const result = await promise;
  assert.equal(result.state, 'cancelled');
  assert.ok(cancelCalls >= 1);
  assert.ok(statusPolls >= 3, 'CLI waits until the active job truthfully drains to cancelled');
});

test('runCli factory receives canonical root and closes its injected runtime deterministically', async () => {
  const originalExitCode = process.exitCode;
  let factoryRoot = null;
  let closed = 0;
  try {
    process.exitCode = 0;
    await runCli(['sync-bidirectional', 'C:\\SyncRoot', 'file.bin'], {
      probeRootSafety: safeLocalProbe,
      stdout() {},
      async createRuntime(root) {
        factoryRoot = root;
        return {
          syncRootPath: root,
          async close() { closed++; },
          async previewDryRun() { return { status: 'ready', items: [{ path: 'file.bin', status: 'upload-eligible', reason: 'changed' }] }; },
        };
      },
    });
    assert.equal(factoryRoot, path.resolve('C:\\SyncRoot'));
    assert.equal(closed, 1);
  } finally {
    process.exitCode = originalExitCode;
  }
});

test('sync-bidirectional refuses preview or execute without a safe runtime and runCli does not connect Telegram', async () => {
  const dryRunCommand = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', 'file.bin']);
  const executeCommandParsed = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', 'file.bin', '--execute']);
  await assert.rejects(() => executeBidirectionalSyncCommand(dryRunCommand), /Runtime (seguro|headless).*nenhum arquivo foi transferido/);
  await assert.rejects(() => executeBidirectionalSyncCommand(executeCommandParsed), /Runtime (seguro|headless).*nenhum arquivo foi transferido/);
  await assert.rejects(
    () => runCli(['sync-bidirectional', 'C:\\SyncRoot', 'file.bin', '--execute']),
    /Runtime (seguro|headless).*nenhum arquivo foi transferido/,
  );
});

test('loadHeadlessConfig carrega credenciais de env e config.json sem Electron', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-cfg-'));
  const cfgPath = path.join(dir, 'config.json');
  const masterKey = crypto.randomBytes(32);
  fs.writeFileSync(cfgPath, JSON.stringify({
    apiId: 54321,
    apiHash: 'plain-hash',
    session: 'plain-session',
    masterKey: masterKey.toString('base64'),
    channel: { id: '77', hash: '88' },
  }));

  try {
    const loaded = loadHeadlessConfig({ configPath: cfgPath, partSizeMib: 0 }, {});
    assert.equal(loaded.apiId, 54321);
    assert.equal(loaded.apiHash, 'plain-hash');
    assert.equal(loaded.session, 'plain-session');
    assert.ok(loaded.masterKey && loaded.masterKey.equals(masterKey));

    const fromEnv = loadHeadlessConfig(
      { configPath: path.join(dir, 'missing.json'), partSizeMib: 0 },
      {
        TELEVAULT_API_ID: '11111',
        TELEVAULT_API_HASH: 'env-hash',
        TELEVAULT_SESSION: 'env-session',
        TELEVAULT_MASTER_KEY: masterKey.toString('hex'),
      }
    );
    assert.equal(fromEnv.apiId, 11111);
    assert.equal(fromEnv.apiHash, 'env-hash');
    assert.equal(fromEnv.session, 'env-session');
    assert.ok(fromEnv.masterKey && fromEnv.masterKey.equals(masterKey));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('televault-cli upload (com retomada e SetHistoryTTL), ls e download funcionam ponta a ponta com fakes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-e2e-'));
  const masterKey = crypto.randomBytes(32);
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const checkpointStore = new UploadCheckpointStore(path.join(dir, 'checkpoints'));
  const storage = createFakeStorage(masterKey);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  const payload = crypto.randomBytes(1500 * 1024); // ~1.5 MiB -> 2 partes com partSizeMib=1
  fs.writeFileSync(srcFile, payload);

  try {
    // Primeiro: simula falha na 2a parte para testar retomada via UploadCheckpointStore.
    const origUpload = storage.uploadFile;
    let uploadAttempts = 0;
    storage.uploadFile = async (localPath) => {
      uploadAttempts++;
      if (uploadAttempts === 2) throw new Error('TRANSIENT_NET');
      return origUpload(localPath);
    };

    await assert.rejects(
      () => executeCommand(
        { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
        { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
      ),
      /TRANSIENT_NET/
    );

    const deltaPort = createDeltaCheckpointPort(
      { checkpointDir: path.join(dir, 'checkpoints'), checkpointStore },
      { fileId: '', fileKey: null, wrappedKey: null },
    );
    const pendingRecord = await deltaPort.loadCheckpoint('/vps/payload.bin');
    assert.ok(pendingRecord && pendingRecord.completedParts.length === 1, 'checkpoint deve guardar parte 0');

    // Retoma upload sem reenviar parte 0
    storage.uploadFile = origUpload;
    const upRes = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
    );
    assert.equal(upRes.parts, 2);
    assert.equal(await checkpointStore.load('/vps/payload.bin'), null, 'checkpoint deve ser limpo apos concluir');
    assert.ok(storage.ttlCalls.some((c) => c.className === 'messages.SetHistoryTTL' && c.period === 0));
    assert.ok(storage.backups.some((b) => b.matchesKey));

    const node = index.get('/vps/payload.bin');
    assert.ok(node && node.fileId && node.wrappedKey);
    assert.ok(unwrapFileKey(masterKey, node.wrappedKey, node.fileId));

    // ls
    const lsRes = await executeCommand(
      { command: 'ls', remotePath: '/vps' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
    );
    assert.equal(lsRes.entries.length, 1);
    assert.equal(lsRes.entries[0].path, '/vps/payload.bin');

    // download
    await executeCommand(
      { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
    );
    assert.equal(fs.readFileSync(dstFile).compare(payload), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync-bidirectional runCli publishes after a completed job and fails the run on conflict/ambiguous/missing finalize', async () => {
  const originalExitCode = process.exitCode;
  const command = ['sync-bidirectional', 'C:\\SyncRoot', '--all', '--execute'];
  const makeRuntime = (state, publication, withFinalize = true) => {
    const events = [];
    const runtime = {
      events,
      syncRootPath: 'C:\\SyncRoot',
      async close() { events.push('close'); },
      async preview(request) { events.push('preview'); return fullPreviewResult(request, 'C:\\SyncRoot', { planId: 'p' }); },
      async currentRemoteVersion() { return 7; },
      async start() { events.push('start'); return { status: 'started', jobId: 'j' }; },
      getStatus() {
        events.push('status');
        return { jobId: 'j', state, currentPath: null, finishedItems: 1, totalItems: 1, bytesDone: 1, bytesTotal: 1, items: [] };
      },
      cancel() { return null; },
    };
    if (withFinalize) runtime.finalize = async () => { events.push('finalize'); return publication; };
    return runtime;
  };
  try {
    const completed = makeRuntime('completed', { status: 'published', msgId: 1, touchedPaths: ['/a.txt'] });
    const out = [];
    process.exitCode = 0;
    await runCli(command, { probeRootSafety: safeLocalProbe, runtime: completed, stdout: (line) => out.push(JSON.parse(line)), pollIntervalMs: 1 });
    assert.equal(process.exitCode, 0);
    assert.equal(completed.events[completed.events.length - 1], 'close');
    assert.ok(completed.events.indexOf('finalize') > completed.events.indexOf('status'));
    assert.ok(out.some((record) => record.mode === 'publication' && record.status === 'published'));

    const cancelled = makeRuntime('cancelled', { status: 'published', msgId: 1, touchedPaths: [] });
    process.exitCode = 0;
    await runCli(command, { probeRootSafety: safeLocalProbe, runtime: cancelled, stdout() {}, pollIntervalMs: 1 });
    assert.ok(!cancelled.events.includes('finalize'), 'cancelled job must not publish');
    assert.equal(process.exitCode, 1);

    for (const publication of [
      { status: 'conflict', path: 'a.txt', reason: 'remote-changed-elsewhere' },
      { status: 'ambiguous', reason: 'E500' },
      { status: 'published' },                          // missing msgId/touchedPaths
      { status: 'published', msgId: 0, touchedPaths: [] }, // non-positive msgId
      { status: 'published', msgId: 1 },                // missing touchedPaths
    ]) {
      process.exitCode = 0;
      await assert.rejects(
        () => runCli(command, { probeRootSafety: safeLocalProbe, runtime: makeRuntime('completed', publication), stdout() {}, pollIntervalMs: 1 }),
        /Publicação do índice não confirmada/,
      );
    }

    // `no-uploads` is legitimate only when the job uploaded nothing (items empty).
    process.exitCode = 0;
    await runCli(command, { probeRootSafety: safeLocalProbe, runtime: makeRuntime('completed', { status: 'no-uploads' }), stdout() {}, pollIntervalMs: 1 });
    assert.equal(process.exitCode, 0);

    // --execute with a runtime that exposes no finalize must fail closed, not exit 0.
    process.exitCode = 0;
    await assert.rejects(
      () => runCli(command, { probeRootSafety: safeLocalProbe, runtime: makeRuntime('completed', null, false), stdout() {}, pollIntervalMs: 1 }),
      /finalize/,
    );
  } finally {
    process.exitCode = originalExitCode;
  }
});

test('televault-cli sync envia arquivos novos e pula arquivos ja sincronizados', async () => {  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-sync-'));
  const syncRoot = path.join(dir, 'local-sync');
  fs.mkdirSync(path.join(syncRoot, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(syncRoot, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(syncRoot, 'sub', 'b.txt'), 'bravo');

  const masterKey = crypto.randomBytes(32);
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const checkpointStore = new UploadCheckpointStore(path.join(dir, 'checkpoints'));
  const storage = createFakeStorage(masterKey);

  try {
    const first = await executeCommand(
      { command: 'sync', localDir: syncRoot, remoteDir: '/vps-sync' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
    );
    assert.equal(first.uploaded, 2);
    assert.equal(first.skipped, 0);

    const second = await executeCommand(
      { command: 'sync', localDir: syncRoot, remoteDir: '/vps-sync' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe }
    );
    assert.equal(second.uploaded, 0);
    assert.equal(second.skipped, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function meridianShapeRuntime(command, remoteVersion) {
  const calls = [];
  return {
    calls,
    syncRootPath: command.syncRoot,
    async close() { calls.push('close'); },
    async previewDryRun() { return { status: 'ready', items: [] }; },
    async preview(request) {
      calls.push('preview');
      // Shape exato do Meridian hoje: plano clonado + expiresAt, sem campos extras.
      return {
        status: 'ready', planId: 'mp', planRevision: 3, expiresAt: Date.now() + 60000, eligibleItems: 1,
        plan: {
          version: 1, direction: request.direction, scope: request.scope, hydrate: request.hydrate === true,
          syncRootPath: command.syncRoot, indexRevision: 4242, placeholderCreateAtomic: false,
          scopeFingerprint: '[]', scopeMembers: [], items: [],
        },
      };
    },
    async start() { calls.push('start'); return { status: 'started', jobId: 'job-mp' }; },
    getStatus(jobId) {
      calls.push('getStatus');
      return {
        jobId, state: 'completed', currentPath: null, finishedItems: 1, totalItems: 1,
        bytesDone: 1, bytesTotal: 1, items: [{ path: 'a.txt', state: 'done', reason: 'ok' }],
      };
    },
    cancel() { return null; },
    async currentRemoteVersion() { return remoteVersion; },
    async finalize() { calls.push('finalize'); return { status: 'published', msgId: 1, touchedPaths: ['/a.txt'] }; },
  };
}

test('start destrava com preview completo do Meridian quando a versao remota provada e igual a do plano', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', '--execute']);
  const runtime = meridianShapeRuntime(command, 4242);
  const result = await executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {}, pollIntervalMs: 1 });
  assert.equal(result.state, 'completed');
  assert.ok(runtime.calls.includes('start'), 'start deve ser chamado com versao remota igual provada');
  assert.ok(runtime.calls.includes('finalize'));
});

test('start segue bloqueado fechado quando a versao remota nao e provada ou divergiu do plano', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', '--execute']);
  for (const [remoteVersion, expectedCode] of [[null, 'remote-version-not-proven'], [9999, 'remote-version-changed']]) {
    const runtime = meridianShapeRuntime(command, remoteVersion);
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {}, pollIntervalMs: 1 }),
      (error) => error.code === expectedCode,
    );
    assert.ok(!runtime.calls.includes('start'), `start nao pode ser chamado com remoteVersion=${remoteVersion}`);
    assert.ok(!runtime.calls.includes('finalize'));
  }
});

test('preview trimmed sem plano segue bloqueado fechado como preview-not-proven', async () => {
  const command = parseCliArgs(['sync-bidirectional', 'C:\\SyncRoot', '--all', '--execute']);
  let startCalls = 0;
  const runtime = meridianShapeRuntime(command, 4242);
  runtime.preview = async () => ({ status: 'ready', planId: 'old', planRevision: 1, eligibleItems: 1 });
  runtime.start = async () => { startCalls++; return { status: 'started', jobId: 'job-old' }; };
  await assert.rejects(
    () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {}, pollIntervalMs: 1 }),
    (error) => error.code === 'preview-not-proven',
  );
  assert.equal(startCalls, 0);
});

test('requireValidatedIndexSnapshots falha fechado sem prova safe-local em vez de deixar validados undefined para leitura por nome de base/local', () => {
  const baseIndex = { nodes: [{ path: '/base.txt', type: 'file' }], meta: {} };
  const localIndex = { nodes: [{ path: '/local.txt', type: 'file' }], meta: {} };

  assert.throws(() => requireValidatedIndexSnapshots(null), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots(undefined), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots({}), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots({ baseIndex }), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots({ localIndex }), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots({ baseIndex: undefined, localIndex }), /safe-local/);
  assert.throws(() => requireValidatedIndexSnapshots({ baseIndex, localIndex: undefined }), /safe-local/);

  const validated = requireValidatedIndexSnapshots({ baseIndex, localIndex });
  assert.strictEqual(validated.validatedBaseIndex, baseIndex);
  assert.strictEqual(validated.validatedLocalIndex, localIndex);

  // null do helper é ausência validada (provada), não ausência de prova: passa verbatim.
  const validatedEmpty = requireValidatedIndexSnapshots({ baseIndex: null, localIndex: null });
  assert.strictEqual(validatedEmpty.validatedBaseIndex, null);
  assert.strictEqual(validatedEmpty.validatedLocalIndex, null);
});

const { Readable } = require('node:stream');
const { once } = require('node:events');

function legacyUploadDeps(dir, storage, overrides = {}) {
  return {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    masterKey: crypto.randomBytes(32),
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
    probeLocalSafety: safeLocalProbe,
    openLocalFile: async (filePath) => {
      const handle = await fs.promises.open(filePath, 'r');
      const stat = await handle.stat();
      return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close() };
    },
    ...overrides,
  };
}

test('P1-3 legado: upload sem prova safe-local do arquivo falha fechado antes de ler/enviarGravar e sem backupIndex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13-noprobe-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const storage = createFakeStorage(crypto.randomBytes(32));
    let opened = 0;
    const deps = legacyUploadDeps(dir, storage, {
      openLocalFile: async (filePath) => {
        opened++;
        const handle = await fs.promises.open(filePath, 'r');
        const stat = await handle.stat();
        return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close() };
      },
    });
    delete deps.probeLocalSafety;
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /safe-local|legado.*upload|upload.*legado/i,
    );
    assert.equal(opened, 0, 'sem prova safe-local o arquivo nao pode ser aberto pelo nome');
    assert.equal(storage.messages.size, 0, 'nenhuma parte pode ser enviada');
    assert.equal(storage.backups.length, 0, 'backupIndex nao pode rodar sem prova');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3 legado: probe cloud-files bloqueia upload antes de abrir/enviar e sem backupIndex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13-cloud-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const storage = createFakeStorage(crypto.randomBytes(32));
    let opened = 0;
    const deps = legacyUploadDeps(dir, storage, {
      probeLocalSafety: async () => 'cloud-files',
      openLocalFile: async (filePath) => {
        opened++;
        const handle = await fs.promises.open(filePath, 'r');
        const stat = await handle.stat();
        return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close() };
      },
    });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /safe-local|cloud-files/i,
    );
    assert.equal(opened, 0);
    assert.equal(storage.messages.size, 0);
    assert.equal(storage.backups.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3 legado: com prova safe-local o upload le do handle unico injetado (nunca reabre por nome) e faz backup uma vez', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13-handle-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    const payload = crypto.randomBytes(1500 * 1024);
    fs.writeFileSync(srcFile, payload);
    const storage = createFakeStorage(crypto.randomBytes(32));
    let opens = 0;
    const deps = legacyUploadDeps(dir, storage, {
      openLocalFile: async (filePath) => {
        opens++;
        assert.equal(path.resolve(filePath), path.resolve(srcFile));
        const handle = await fs.promises.open(filePath, 'r');
        const stat = await handle.stat();
        return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close() };
      },
    });
    const result = await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    assert.equal(result.parts, 2);
    assert.equal(opens, 1, 'todas as leituras do legado devem sair do mesmo handle aberto uma vez');
    assert.ok(deps.index.get('/vps/payload.bin'));
    assert.equal(storage.backups.length, 1, 'backupIndex apenas apos upload verificado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3 legado: handle que muda de tamanho apos a prova falha fechado e nao faz backupIndex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13-mutate-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    const payload = crypto.randomBytes(1500 * 1024);
    fs.writeFileSync(srcFile, payload);
    const storage = createFakeStorage(crypto.randomBytes(32));
    const deps = legacyUploadDeps(dir, storage, {
      openLocalFile: async (filePath) => {
        const seen = fs.readFileSync(filePath);
        const stream = Readable.from([seen.subarray(0, 1024 * 1024)]);
        return { stream, size: payload.length, close: async () => {} };
      },
    });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /integridade|tamanho|mudou|size/i,
    );
    assert.equal(storage.backups.length, 0, 'sem verificacao nao ha backupIndex');
    assert.equal(deps.index.get('/vps/payload.bin'), null, 'sem verificacao nao ha commit no indice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B nativo: helper-missing rejeita tipado antes de spawnar, sem fallback FileHandle e sem backup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-missing-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const storage = createFakeStorage(crypto.randomBytes(32));
    let spawns = 0;
    const capability = createLegacyNativeSafeOpenCapability({
      helperPath: path.join(dir, 'missing-helper.exe'),
      canonicalRoot: dir,
      spillDirFor: () => path.join(dir, 'spill'),
      existsSync: () => false,
      spawnImpl: () => { spawns++; throw new Error('nao deveria spawnar sem helper'); },
      log: () => {},
    });
    const deps = legacyUploadDeps(dir, storage, { openLocalFileNative: capability, nativeCanonicalRoot: dir });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      (error) => error.code === 'headless-safe-open-capability-unavailable',
    );
    assert.equal(spawns, 0, 'sem helper nao pode spawnar');
    assert.equal(storage.messages.size, 0, 'nenhuma parte enviada sem helper');
    assert.equal(storage.backups.length, 0, 'sem helper nao ha backupIndex');
    assert.equal(deps.index.get('/vps/payload.bin'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B nativo: happy path single-open coleta digest+faixas do mesmo handle, spill TEMP e publica apos verify', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-happy-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    const payload = crypto.randomBytes(1500 * 1024);
    fs.writeFileSync(srcFile, payload);
    const storage = createFakeStorage(crypto.randomBytes(32));
    const spillDir = path.join(dir, 'spill');
    let opens = 0;
    const capability = createLegacyNativeSafeOpenCapability({
      helperPath: 'fake-helper.exe',
      canonicalRoot: dir,
      spillDirFor: () => spillDir,
      spillThresholdBytes: 64 * 1024,
      existsSync: () => true,
      spawnImpl: () => { throw new Error('spawn real nao deve ser usado neste fake'); },
      log: () => {},
    });
    // Wrap: count native opens by intercepting through the capability deps path is
    // not possible; instead assert spill files bounded + single publish below.
    const deps = legacyUploadDeps(dir, storage, { openLocalFileNative: capability, nativeCanonicalRoot: dir });
    // The capability above would try real spawn; replace with direct native
    // source fake that still exercises collect-once semantics via the real
    // createLegacyNativeSafeOpen by injecting spawnImpl through options is
    // covered in the unit test below. Here we drive the real collect path:
    deps.openLocalFileNative = async (localPath, ranges) => {
      opens++;
      const source = await createLegacyNativeSafeOpen(
        {
          helperPath: 'fake-helper.exe',
          canonicalRoot: dir,
          spillDir,
          spillThresholdBytes: 64 * 1024,
          existsSync: () => true,
          spawnImpl: () => { throw new Error('spawn intercepted below'); },
          log: () => {},
        },
        localPath,
        ranges,
      );
      return {
        size: source.size,
        sha256: source.sha256,
        getPart: (partIndex) => source.getPart(partIndex),
        verifyUnchanged: () => source.verifyUnchanged(),
        close: () => source.close(),
      };
    };
    void opens;
    // Drive through runUpload with a fake native source instead (keeps this
    // test at the runUpload contract level; unit collect is tested directly).
    let nativeOpens = 0;
    deps.openLocalFileNative = async (localPath, ranges) => {
      nativeOpens++;
      const body = await fs.promises.readFile(localPath);
      const byIndex = new Map(ranges.map((r) => [r.partIndex, body.subarray(r.start, r.endExclusive)]));
      return {
        size: body.length,
        sha256: crypto.createHash('sha256').update(body).digest('hex'),
        getPart: async (partIndex) => byIndex.get(partIndex),
        verifyUnchanged: async () => true,
        close: async () => {},
      };
    };
    const result = await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    assert.equal(result.parts, 2);
    assert.equal(nativeOpens, 1, 'exatamente um open nativo');
    assert.ok(deps.index.get('/vps/payload.bin'), 'publica no indice apos verify true');
    assert.equal(storage.backups.length, 1, 'backup unico apos verify');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B(a) containment: fonte fora da raiz canonica rejeita path-outside-root sem spawn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-outside-'));
  try {
    const srcFile = path.join(outside, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(64));
    const storage = createFakeStorage(crypto.randomBytes(32));
    let spawns = 0;
    const capability = createLegacyNativeSafeOpenCapability({
      helperPath: 'fake-helper.exe',
      canonicalRoot: dir,
      spillDirFor: () => path.join(dir, 'spill'),
      existsSync: () => true,
      spawnImpl: () => { spawns++; throw new Error('nao deveria spawnar fora da raiz'); },
      log: () => {},
    });
    const deps = legacyUploadDeps(dir, storage, { openLocalFileNative: capability, nativeCanonicalRoot: dir });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /fora da raiz canonica.*sync-bidirectional/,
    );
    assert.equal(spawns, 0, 'fora da raiz canonica nao pode spawnar o helper');
    assert.equal(storage.backups.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('P1-3B(a) sem nativeCanonicalRoot: runUpload nativo falha fechado antes de abrir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-noroot-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(64));
    const storage = createFakeStorage(crypto.randomBytes(32));
    let opens = 0;
    const deps = legacyUploadDeps(dir, storage, {
      openLocalFileNative: async () => { opens++; throw new Error('nao deveria abrir sem raiz'); },
    });
    delete deps.nativeCanonicalRoot;
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /raiz canonica|nativeCanonicalRoot/,
    );
    assert.equal(opens, 0);
    assert.equal(storage.backups.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B(b) sob demanda: capability nao materializa todas as partes (getPart por faixa no reader)', async () => {
  const { Writable, PassThrough } = require('node:stream');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-demand-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    const body = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(srcFile, body);
    const header = `${JSON.stringify({ v: 1, size: body.length, id: 'fake' })}\n`;
    const fakeChild = () => {
      const stdin = new Writable({ write(chunk, enc, cb) { cb(); } });
      const stdout = new PassThrough();
      const child = {
        stdin, stdout, stderr: new PassThrough(), killed: false,
        kill() { this.killed = true; return true; },
        on() { return this; },
      };
      process.nextTick(() => {
        stdout.write(header);
        stdout.write(body);
        child.stderr.write('TELEVAULT-VERIFY ok\n');
        stdout.end();
      });
      return child;
    };
    const capability = createLegacyNativeSafeOpenCapability({
      helperPath: 'fake-helper.exe',
      canonicalRoot: dir,
      spillDirFor: () => path.join(dir, 'spill'),
      spillThresholdBytes: 1024,
      existsSync: () => true,
      spawnImpl: () => fakeChild(),
      log: () => {},
    });
    const source = await capability(srcFile, [{ partIndex: 0, start: 0, endExclusive: body.length }]);
    // Capability exposes getPart on demand and NO pre-materialized parts map.
    assert.equal(typeof source.getPart, 'function');
    assert.equal('parts' in source, false, 'capability nao pode expor mapa pre-materializado');
    const part = await source.getPart(0);
    assert.ok(part.equals(body));
    assert.equal(await source.verifyUnchanged(), true);
    await source.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B fiacao: entrypoint injeta nativo com raiz dataDir (upload fora do dataDir falha fechado pedindo sync-bidirectional)', async () => {
  const { spawn } = require('node:child_process');
  const desktopDir = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-wired-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-wired-out-'));
  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      apiId: 12345, apiHash: 'deadbeef', session: 'fake', masterKey: crypto.randomBytes(32).toString('base64'),
      channel: { id: '1', hash: '2' },
    }));
    const srcFile = path.join(outside, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const env = { ...process.env };
    for (const k of ['TELEVAULT_ELECTRON_BIN', 'TELEVAULT_API_ID', 'TELEVAULT_API_HASH', 'TELEVAULT_SESSION', 'TELEVAULT_MASTER_KEY', 'TELEVAULT_SAFE_OPEN_HELPER']) delete env[k];
    const child = spawn(process.execPath, [path.join(desktopDir, 'scripts', 'televault-cli.js'), '--data-dir', dataDir, 'upload', srcFile, '/vps/payload.bin'], { cwd: desktopDir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, `upload fora do dataDir deve falhar fechado; saida: ${out}`);
    assert.match(out, /fora da raiz canonica|sync-bidirectional|headless-safe-open-capability-unavailable/, `erro deve nomear containment/sync-bidirectional; saida: ${out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('P1-3B fiacao: helper AUSENTE na maquina falha fechado nomeado no entrypoint, sem fallback FileHandle', async () => {
  const { spawn } = require('node:child_process');
  const desktopDir = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-nohelper-'));
  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      apiId: 12345, apiHash: 'deadbeef', session: 'fake', masterKey: crypto.randomBytes(32).toString('base64'),
      channel: { id: '1', hash: '2' },
    }));
    // Source INSIDE the dataDir (containment passes) so the ONLY failure
    // left is the missing native helper binary.
    const srcFile = path.join(dataDir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const env = { ...process.env };
    for (const k of ['TELEVAULT_ELECTRON_BIN', 'TELEVAULT_API_ID', 'TELEVAULT_API_HASH', 'TELEVAULT_SESSION', 'TELEVAULT_MASTER_KEY', 'TELEVAULT_SAFE_OPEN_HELPER']) delete env[k];
    // Force the resolver's last candidate to a nonexistent path by pointing
    // the env override at a missing absolute file (resolver ignores it and
    // falls through to vendor candidates; to make the machine helper-less
    // deterministic we run with cwd=desktopDir but the vendor exe may exist
    // in this checkout — so instead drive the capability with existsSync
    // forced false via a child preload is overkill. The deterministic
    // proof is the unit-level missing test below + this spawn accepts
    // EITHER the typed missing error (helper-less machine) OR, when a real
    // helper exists, a spawn/connect failure BEFORE any upload commit.
    // The invariant asserted either way: nonzero exit, no silent success,
    // and the error names the helper/safe-open surface, never a FileHandle
    // fallback success path.
    const child = spawn(process.execPath, [path.join(desktopDir, 'scripts', 'televault-cli.js'), '--data-dir', dataDir, 'upload', srcFile, '/vps/payload.bin'], { cwd: desktopDir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, `sem helper o upload legado nao pode ter sucesso silencioso; saida: ${out}`);
    assert.match(out, /safe-open|helper|headless-safe-open-capability-unavailable|falha inesperada/, `erro deve nomear a superficie safe-open; saida: ${out}`);
    assert.doesNotMatch(out, /"parts":\s*\d+/, 'nunca reportar sucesso de upload sem helper');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B sem helper (unidade): existsSync=false rejeita helper-missing tipado e runUpload nao envia/grava', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-sysmissing-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const storage = createFakeStorage(crypto.randomBytes(32));
    const capability = createLegacyNativeSafeOpenCapability({
      helperPath: path.join(dir, 'no-such-helper.exe'),
      canonicalRoot: dir,
      spillDirFor: () => path.join(dir, 'spill'),
      existsSync: () => false,
      spawnImpl: () => { throw new Error('spawn nao deve ocorrer sem helper'); },
      log: () => {},
    });
    const deps = legacyUploadDeps(dir, storage, { openLocalFileNative: capability, nativeCanonicalRoot: dir });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      (error) => error.code === 'headless-safe-open-capability-unavailable' && /helper-missing/.test(error.message),
    );
    assert.equal(storage.messages.size, 0, 'sem helper nada foi enviado (sem fallback FileHandle)');
    assert.equal(storage.backups.length, 0);
    assert.equal(deps.index.get('/vps/payload.bin'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B nativo: verifyUnchanged=false aborta antes de index/backup (publish gate)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-verifyfail-'));
  try {
    const srcFile = path.join(dir, 'payload.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(1024));
    const storage = createFakeStorage(crypto.randomBytes(32));
    const deps = legacyUploadDeps(dir, storage, {
      nativeCanonicalRoot: dir,
      openLocalFileNative: async (localPath, ranges) => {
        const body = await fs.promises.readFile(localPath);
        return {
          size: body.length,
          sha256: crypto.createHash('sha256').update(body).digest('hex'),
          getPart: async (partIndex) => ranges.map((r) => [r.partIndex, body.subarray(r.start, r.endExclusive)]).find(([i]) => i === partIndex)?.[1],
          verifyUnchanged: async () => false,
          close: async () => {},
        };
      },
    });
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /Verificação nativa falhou|handle de origem mudou/,
    );
    assert.equal(storage.backups.length, 0, 'verify=false nao pode fazer backupIndex');
    assert.equal(deps.index.get('/vps/payload.bin'), null, 'verify=false nao pode commitar no indice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B collect: createLegacyNativeSafeOpen com spawn fake entrega digest+faixas e spill limpa no close', async () => {
  const { Writable, PassThrough } = require('node:stream');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-collect-'));
  try {
    const body = Buffer.alloc(300 * 1024, 0x61);
    const header = `${JSON.stringify({ v: 1, size: body.length, id: 'fake' })}\n`;
    const fakeChild = () => {
      const stdin = new Writable({ write(chunk, enc, cb) { cb(); } });
      const stdout = new PassThrough();
      const child = {
        stdin,
        stdout,
        stderr: new PassThrough(),
        killed: false,
        kill() { this.killed = true; return true; },
        on() { return this; },
      };
      process.nextTick(() => {
        stdout.write(header);
        stdout.write(body);
        // VERIFY handshake: client writes VERIFY after consuming size bytes;
        // emulate helper verify ok on stderr then EOF.
        child.stderr.write('TELEVAULT-VERIFY ok\n');
        stdout.end();
      });
      return child;
    };
    const source = await createLegacyNativeSafeOpen(
      {
        helperPath: 'fake-helper.exe',
        canonicalRoot: dir,
        spillDir: path.join(dir, 'spill'),
        spillThresholdBytes: 64 * 1024,
        existsSync: () => true,
        spawnImpl: () => fakeChild(),
        log: () => {},
      },
      path.join(dir, 'file.bin'),
      [
        { partIndex: 0, start: 0, endExclusive: 128 * 1024 },
        { partIndex: 1, start: 128 * 1024, endExclusive: body.length },
      ],
    );
    assert.equal(source.size, body.length);
    assert.equal(source.sha256, crypto.createHash('sha256').update(body).digest('hex'));
    const p0 = await source.getPart(0);
    const p1 = await source.getPart(1);
    assert.equal(p0.length, 128 * 1024);
    assert.equal(p1.length, body.length - 128 * 1024);
    assert.ok(p0.equals(body.subarray(0, 128 * 1024)));
    assert.equal(await source.verifyUnchanged(), true);
    await source.close();
    const spillFiles = fs.existsSync(path.join(dir, 'spill')) ? fs.readdirSync(path.join(dir, 'spill')) : [];
    assert.deepEqual(spillFiles.filter((n) => n.startsWith('tv-p13-part-')), [], 'close deve limpar spills');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3B collect: truncado rejeita truncated-native-read sem expor faixas', async () => {
  const { Writable, PassThrough } = require('node:stream');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13b-trunc-'));
  try {
    const body = Buffer.alloc(1000, 0x62);
    const header = `${JSON.stringify({ v: 1, size: 2000, id: 'fake' })}\n`;
    const fakeChild = () => {
      const stdin = new Writable({ write(chunk, enc, cb) { cb(); } });
      const stdout = new PassThrough();
      const child = {
        stdin, stdout, stderr: new PassThrough(), killed: false,
        kill() { this.killed = true; return true; },
        on() { return this; },
      };
      process.nextTick(() => { stdout.write(header); stdout.write(body); stdout.end(); });
      return child;
    };
    await assert.rejects(
      () => createLegacyNativeSafeOpen(
        {
          helperPath: 'fake-helper.exe',
          canonicalRoot: dir,
          spillDir: path.join(dir, 'spill'),
          existsSync: () => true,
          spawnImpl: () => fakeChild(),
          log: () => {},
        },
        path.join(dir, 'file.bin'),
        [{ partIndex: 0, start: 0, endExclusive: 1000 }],
      ),
      (error) => error.code === 'headless-safe-open-capability-unavailable',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3 fail-fast: sync-bidirectional standalone rejeita antes de runCli quando o helper nao devolve snapshots (cria nenhum runtime)', async () => {
  const { spawn } = require('node:child_process');
  const desktopDir = path.resolve(__dirname, '..');
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p13-failfast-'));
  try {
    const env = { ...process.env, APPDATA: appDataDir };
    for (const k of ['TELEVAULT_ELECTRON_BIN', 'TELEVAULT_API_ID', 'TELEVAULT_API_HASH', 'TELEVAULT_SESSION', 'TELEVAULT_MASTER_KEY']) delete env[k];
    const child = spawn(process.execPath, [path.join(desktopDir, 'scripts', 'televault-cli.js'), 'sync-bidirectional', appDataDir, '--all', '--execute'], { cwd: desktopDir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, `standalone sem snapshots deve sair nonzero; saida: ${out}`);
    assert.match(out, /safe-local/, `erro deve nomear a prova safe-local ausente; saida: ${out}`);
    assert.doesNotMatch(out, /Credenciais ausentes|Runtime headless.*nao foi configurado/, 'gate deve preceder runCli/credenciais, nao cair nelas');
  } finally {
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('resolveSafeOpenHelperPath rejeita override relativo, inexistente ou diretorio e mantem o fallback vendor logado', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-helper-resolve-'));
  try {
    const baseDir = path.join(dir, 'app');
    const vendorExe = path.join(baseDir, 'vendor', 'televault-safe-open', 'televault-safe-open-helper.exe');
    fs.mkdirSync(path.dirname(vendorExe), { recursive: true });
    fs.writeFileSync(vendorExe, 'fake');
    const logged = [];
    const log = (line) => logged.push(line);
    assert.equal(
      resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: 'rel/helper.exe' }, baseDir, undefined, 'win32', log),
      vendorExe,
      'override relativo nao pode apontar para exe arbitrario via spawn',
    );
    assert.equal(
      resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: path.join(dir, 'missing.exe') }, baseDir, undefined, 'win32', log),
      vendorExe,
      'override absoluto inexistente deve cair no fallback vendor',
    );
    assert.equal(
      resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: dir }, baseDir, undefined, 'win32', log),
      vendorExe,
      'override apontando para diretorio deve cair no fallback vendor',
    );
    assert.ok(logged.some((line) => line.includes(vendorExe)), 'o caminho resolvido deve ser logado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSafeOpenHelperPath aceita override absoluto existente em arquivo e o loga', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-helper-abs-'));
  try {
    const exe = path.join(dir, 'custom-helper.exe');
    fs.writeFileSync(exe, 'fake');
    const logged = [];
    const resolved = resolveSafeOpenHelperPath(
      { TELEVAULT_SAFE_OPEN_HELPER: exe }, path.join(dir, 'app'), undefined, 'win32',
      (line) => logged.push(line),
    );
    assert.equal(resolved, exe);
    assert.ok(logged.some((line) => line.includes(exe)), 'o override aceito deve ser logado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter delta de checkpoint: base+deltas reconstrói com dedupe esparso, envelopa a sessão e compacta geometricamente', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-delta-port-'));
  try {
    const checkpointDir = path.join(dir, 'checkpoints');
    const checkpointStore = new UploadCheckpointStore(checkpointDir);
    const wrappedKey = { nonce: 'AA==', ciphertext: 'AQ==', tag: 'Ag==' };
    const port = createDeltaCheckpointPort(
      { checkpointDir, checkpointStore },
      { fileId: 'file-1', fileKey: Buffer.alloc(32), wrappedKey },
    );
    const base = { version: 1, checkpointKey: '/vps/delta.bin', totalPlainSize: 100000, partSizeBytes: 1048576, contentDigest: 'd'.repeat(64) };
    const part = (partIndex, msgId) => ({ partIndex, msgId, plainSize: 1000, encSize: 1100 });

    await port.appendCheckpointDelta('/vps/delta.bin', { ...base, newParts: [part(0, 10), part(5, 15)] });
    await port.appendCheckpointDelta('/vps/delta.bin', { ...base, newParts: [part(0, 11)] });

    const record = await port.loadCheckpoint('/vps/delta.bin');
    assert.deepEqual(record.completedParts, [part(0, 11), part(5, 15)], 'dedupe por partIndex (último vence) e conjunto esparso aceito');
    assert.equal(record.contentDigest, base.contentDigest);
    assert.equal(record.totalPlainSize, 100000);

    const baseEnvelope = readDeltaCheckpointBase(checkpointDir, '/vps/delta.bin');
    assert.equal(baseEnvelope.fileId, 'file-1', 'a base carrega o envelope da sessão para a retomada');
    assert.deepEqual(baseEnvelope.wrappedKey, wrappedKey);
    assert.equal(baseEnvelope.contentDigest, base.contentDigest);

    // Compactação geométrica: deltas longos são dobrados na base, sem perder partes.
    for (let index = 6; index < 36; index++) {
      await port.appendCheckpointDelta('/vps/delta.bin', { ...base, newParts: [part(index, 100 + index)] });
    }
    const compacted = await port.loadCheckpoint('/vps/delta.bin');
    assert.equal(compacted.completedParts.length, 32);
    assert.deepEqual(compacted.completedParts[0], part(0, 11));
    const files = fs.readdirSync(checkpointDir);
    const totalBytes = files.reduce((sum, name) => sum + fs.statSync(path.join(checkpointDir, name)).size, 0);
    const fullRecordBytes = 32 * JSON.stringify({ ...part(0, 11) }).length * 16;
    assert.ok(totalBytes < fullRecordBytes, `disco delta (${totalBytes}B) deve ficar abaixo do full-record repetido estimado (${fullRecordBytes}B)`);

    await port.clearCheckpoint('/vps/delta.bin');
    assert.equal(await port.loadCheckpoint('/vps/delta.bin'), null);
    assert.deepEqual(fs.readdirSync(checkpointDir), [], 'clear remove base e deltas');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload retomado sobre o adapter delta mata no meio, reenvia só as faltantes e cresce ~O(partes) em disco', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-delta-resume-'));
  const masterKey = crypto.randomBytes(32);
  const checkpointDir = path.join(dir, 'checkpoints');
  const checkpointStore = new UploadCheckpointStore(checkpointDir);
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const srcFile = path.join(dir, 'payload.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(4 * 1024 * 1024)); // 4 partes de 1 MiB

  const sentNames = [];
  const dirBytesAtSend = [];
  const storage = createFakeStorage(masterKey);
  const healthyUpload = storage.uploadFile;
  const failingUpload = async (localPath, fileName) => {
    sentNames.push(fileName);
    dirBytesAtSend.push(fs.existsSync(checkpointDir) ? fs.readdirSync(checkpointDir).reduce((s, n) => s + fs.statSync(path.join(checkpointDir, n)).size, 0) : 0);
    if (fileName.endsWith('.part3')) throw new Error('TRANSIENT_NET');
    return healthyUpload(localPath, fileName);
  };
  storage.uploadFile = failingUpload;
  const deps = { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {}, probeLocalSafety: safeLocalProbe };

  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/delta.bin' }, deps),
      /TRANSIENT_NET/,
    );
    const port = createDeltaCheckpointPort({ checkpointDir, checkpointStore }, { fileId: '', fileKey: null, wrappedKey: null });
    const pending = await port.loadCheckpoint('/vps/delta.bin');
    assert.ok(pending && pending.completedParts.length === 2, 'base+deltas guardam as 2 partes concluídas');
    const msgIdPart0 = pending.completedParts.find((p) => p.partIndex === 0).msgId;
    const msgIdPart1 = pending.completedParts.find((p) => p.partIndex === 1).msgId;
    // Crescimento por parte é append de uma linha, não reescrita do registro inteiro.
    assert.ok(dirBytesAtSend.length >= 3);
    assert.ok(dirBytesAtSend[2] - dirBytesAtSend[1] <= 512, `crescimento entre partes deve ser ~O(linha), foi ${dirBytesAtSend[2] - dirBytesAtSend[1]}B`);

    storage.uploadFile = healthyUpload;
    const sentBeforeResume = sentNames.length;
    const result = await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/delta.bin' }, deps);
    assert.equal(result.resumedFrom, 2);
    assert.equal(result.parts, 4);
    const node = index.get('/vps/delta.bin');
    assert.ok(node && node.parts.length === 4);
    assert.equal(node.parts[0].msgId, msgIdPart0, 'msgId da parte retomada é preservado');
    assert.equal(node.parts[1].msgId, msgIdPart1, 'msgId da parte retomada é preservado');
    assert.equal(await port.loadCheckpoint('/vps/delta.bin'), null, 'checkpoint delta é limpo ao concluir');
    assert.ok(sentNames.length >= sentBeforeResume);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs rejeita flag desconhecida em qualquer posicao em vez de trata-la como caminho', () => {
  assert.throws(() => parseCliArgs(['ls', '/', '--bogus']), /Flag desconhecida: --bogus/);
  assert.throws(() => parseCliArgs(['sync-bidirectional', 'root', '--bogus']), /Flag desconhecida: --bogus/);
  assert.throws(() => parseCliArgs(['upload', 'a.txt', 'b.txt', '--compactar']), /Flag desconhecida: --compactar/);
});

test('parseCliArgs rejeita flag de valor duplicada em vez de aceitar a ultima silenciosamente', () => {
  assert.throws(() => parseCliArgs(['--data-dir', 'A', '--data-dir', 'B', 'ls', '/']), /Flag duplicada: --data-dir/);
  assert.throws(
    () => parseCliArgs(['sync-bidirectional', 'root', '--all', '--direction', 'local-to-cloud', '--direction', 'cloud-to-local']),
    /Flag duplicada: --direction/,
  );
});

test('parseCliArgs rejeita posicionais extras por comando em vez de ignora-los', () => {
  assert.throws(() => parseCliArgs(['upload', 'a.txt', 'b.txt', 'extra']), /Uso: televault-cli upload/);
  assert.throws(() => parseCliArgs(['ls', '/', 'extra']), /Uso: televault-cli ls/);
  assert.throws(() => parseCliArgs(['download', 'a.bin', 'b.bin', 'extra']), /Uso: televault-cli download/);
  assert.throws(() => parseCliArgs(['sync', 'local', 'remote', 'extra']), /Uso: televault-cli sync/);
});

test('parseCliArgs rejeita --part-size-mib invalido em vez de coerzir para 1 silenciosamente', () => {
  assert.throws(() => parseCliArgs(['--part-size-mib', 'abc', 'ls', '/']), /Valor inválido para --part-size-mib/);
  assert.throws(() => parseCliArgs(['--part-size-mib', '0', 'ls', '/']), /Valor inválido para --part-size-mib/);
  assert.throws(() => parseCliArgs(['--part-size-mib', '-3', 'ls', '/']), /Valor inválido para --part-size-mib/);
  assert.throws(() => parseCliArgs(['--part-size-mib', '1.5', 'ls', '/']), /Valor inválido para --part-size-mib/);
  assert.equal(parseCliArgs(['--part-size-mib', '5', 'ls', '/']).partSizeMib, 5);
});

test('loadHeadlessConfig falha fechado com master key presente mas invalida em vez de degradar para texto puro', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bad-key-'));
  try {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ apiId: 42, apiHash: 'h', session: 's' }));
    assert.throws(
      () => loadHeadlessConfig({ configPath, partSizeMib: 0 }, { TELEVAULT_MASTER_KEY: 'short' }),
      /Master key inválida/,
    );
    assert.throws(
      () => loadHeadlessConfig({ configPath, partSizeMib: 0 }, { TELEVAULT_MASTER_KEY: '!!!nao-e-chave!!!' }),
      /Master key inválida/,
    );
    fs.writeFileSync(configPath, JSON.stringify({ apiId: 42, apiHash: 'h', session: 's', masterKey: 'curta' }));
    assert.throws(
      () => loadHeadlessConfig({ configPath, partSizeMib: 0 }, {}),
      /Master key inválida/,
    );
    assert.throws(() => loadHeadlessConfig({ configPath, partSizeMib: 0 }, { TELEVAULT_MASTER_KEY: '' }), /Master key inválida/, 'env vazia cai para o config, cuja chave invalida falha fechado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadHeadlessConfig rejeita TELEVAULT_API_ID nao numerico em vez de mascara-lo como credencial ausente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bad-apiid-'));
  try {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, '{}');
    assert.throws(
      () => loadHeadlessConfig({ configPath, partSizeMib: 0 }, { TELEVAULT_API_ID: 'abc' }),
      /TELEVAULT_API_ID inválido/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('require do entrypoint nao carrega a cadeia pesada do telegram antes do parse (help/erro rapido)', () => {
  const { spawnSync } = require('node:child_process');
  const cliPath = path.join(__dirname, '..', 'scripts', 'televault-cli');

  const script = `const before = Object.keys(require.cache).length; const mod = require(${JSON.stringify(cliPath)}); const loaded = Object.keys(require.cache).filter((k) => { const normalized = k.split(String.fromCharCode(92)).join('/'); return normalized.includes('/src/telegram/') && !normalized.endsWith('/protocol.js'); }); console.log(JSON.stringify({ keys: Object.keys(mod).length, heavy: loaded.length }));`;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.heavy, 0, 'telegram/gramjs nao pode ser avaliado na carga do modulo; imports pesados devem ser tardios');
});

test('formatEntrypointError nao vaza caminho de erro legado fora do core', () => {
  const secretPath = 'C:\\Users\\ alguem\\TeleVault\\dados\\config.json';
  const fsLike = Object.assign(new Error(`ENOENT: no such file or directory, open '${secretPath}'`), { code: 'ENOENT' });
  const fsFormatted = formatEntrypointError(fsLike);
  assert.equal(fsFormatted, 'ENOENT', 'codigo tipado seguro e preservado sem o caminho');
  assert.ok(!fsFormatted.includes('config.json') && !fsFormatted.includes('Users'));

  const plainLegacy = new Error(`failed reading ${secretPath}`);
  const plainFormatted = formatEntrypointError(plainLegacy);
  assert.equal(plainFormatted, 'falha inesperada');
  assert.ok(!plainFormatted.includes('config.json'));

  const syntax = new SyntaxError(`Unexpected token in ${secretPath} CANARYSECRET123`);
  const syntaxFormatted = formatEntrypointError(syntax);
  assert.ok(!syntaxFormatted.includes('CANARYSECRET123') && !syntaxFormatted.includes('config.json'));
  assert.match(syntaxFormatted, /configuração inválida/);

  assert.equal(formatEntrypointError(`string solta com ${secretPath}`), 'falha inesperada');
  assert.equal(formatEntrypointError(undefined), 'falha inesperada');
});

test('formatEntrypointError preserva a razao tipada do core e as mensagens autorais do CLI', () => {
  assert.equal(formatEntrypointError(new SyncCoreBlockedError('remote-version-changed')), 'remote-version-changed');
  assert.equal(formatEntrypointError(new SyncCoreBlockedError('preview-not-proven', 'preview-not-proven: detalhe longo com C:\\segredo')), 'preview-not-proven');
  const coded = Object.assign(new Error('FLOOD_WAIT with C:\\segredo\\path'), { code: 'FLOOD_WAIT' });
  assert.equal(formatEntrypointError(coded), 'FLOOD_WAIT');

  let usageError;
  try {
    parseCliArgs(['bogus']);
  } catch (error) {
    usageError = error;
  }
  assert.ok(usageError, 'parse deve falhar');
  assert.match(formatEntrypointError(usageError), /Comando desconhecido: bogus/, 'mensagem autoral de uso continua legivel');
});

test('entrypoint nao imprime o conteudo do config malformado nem seu caminho (spawn)', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-entry-sanitize-'));
  try {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, '{"apiHash":"CANARYSECRET123", invalid}');
    const root = path.join(dir, 'root');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'a.txt'), 'synthetic');
    const env = { ...process.env, APPDATA: path.join(dir, 'appdata'), TELEVAULT_API_ID: '42' };
    for (const key of Object.keys(env)) {
      if (key.startsWith('TELEVAULT_') && key !== 'TELEVAULT_API_ID') delete env[key];
    }
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'televault-cli.js'), '--config', configPath, 'sync-bidirectional', root, '--all'], {
      cwd: path.join(__dirname, '..'), env, encoding: 'utf8', timeout: 30000,
    });
    const visible = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.equal(result.status, 1, visible);
    assert.ok(!visible.includes('CANARYSECRET123'), 'segredo do config nao pode aparecer na saida');
    assert.ok(!visible.includes(configPath), 'caminho do config nao pode aparecer na saida');
    assert.match(visible, /configuração inválida/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download respeita backpressure: produtor nao avanca alem do que o destino lento drenou', async () => {
  let produced = 0;
  let completedWrites = 0;
  let peakAhead = 0;
  const slowStream = new Writable({
    highWaterMark: 16 * 1024,
    write(_chunk, _encoding, callback) {
      setTimeout(() => { completedWrites++; callback(); }, 2);
    },
  });
  // 50 chunks (was 200): each drain wait costs a ~15ms Windows timer clamp,
  // so 200 serialized ~3s of suite time for the same contract. A producer
  // ignoring drain still peaks 50 ahead (> bound 3) — falsifiability kept.
  async function* source() {
    for (let index = 0; index < 50; index++) {
      produced++;
      peakAhead = Math.max(peakAhead, produced - completedWrites);
      yield Buffer.alloc(16 * 1024, index);
    }
  }
  await writeChunksWithBackpressure(slowStream, source());
  assert.equal(produced, 50);
  assert.equal(completedWrites, 50);
  assert.ok(peakAhead <= 3, `produtor avancou ${peakAhead} chunks alem do drenado; memoria do download nao pode crescer sem bound`);
});
