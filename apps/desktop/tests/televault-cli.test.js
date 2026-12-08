'use strict';

const test = require('node:test');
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
} = require('../scripts/televault-cli');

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
    stdout: (line) => output.push(JSON.parse(line)),
    pollIntervalMs: 1,
    installSigint(handler) { interrupt = handler; return () => {}; },
    runtime: {
      syncRootPath: command.syncRoot,
      async close() {},
      async preview(request) {
        calls.push(['preview', request]);
        return { status: 'ready', planId: 'plan', planRevision: 5, eligibleItems: 1 };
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
      async preview() { return { status: 'ready', planId: 'p', planRevision: 1, eligibleItems: 1 }; },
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
      await runCli(command, { runtime: makeRuntime(state), stdout() {}, pollIntervalMs: 1 });
      assert.equal(process.exitCode, 1, `${state} must not report shell success`);
    }
    process.exitCode = 0;
    await runCli(command, { runtime: makeRuntime('completed'), stdout() {}, pollIntervalMs: 1 });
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
    stdout() {},
    pollIntervalMs: 1,
    installSigint(handler) { interrupt = handler; return () => {}; },
    runtime: {
      syncRootPath: command.syncRoot,
      async close() {},
      async preview() { return { status: 'ready', planId: 'plan', planRevision: 1, eligibleItems: 1 }; },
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
        { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
      ),
      /TRANSIENT_NET/
    );

    const pendingCp = await checkpointStore.load('/vps/payload.bin');
    assert.ok(pendingCp && pendingCp.parts.length === 1, 'checkpoint deve guardar parte 0');

    // Retoma upload sem reenviar parte 0
    storage.uploadFile = origUpload;
    const upRes = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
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
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(lsRes.entries.length, 1);
    assert.equal(lsRes.entries[0].path, '/vps/payload.bin');

    // download
    await executeCommand(
      { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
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
      async preview() { events.push('preview'); return { status: 'ready', planId: 'p', planRevision: 1, eligibleItems: 1 }; },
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
    await runCli(command, { runtime: completed, stdout: (line) => out.push(JSON.parse(line)), pollIntervalMs: 1 });
    assert.equal(process.exitCode, 0);
    assert.equal(completed.events[completed.events.length - 1], 'close');
    assert.ok(completed.events.indexOf('finalize') > completed.events.indexOf('status'));
    assert.ok(out.some((record) => record.mode === 'publication' && record.status === 'published'));

    const cancelled = makeRuntime('cancelled', { status: 'published', msgId: 1, touchedPaths: [] });
    process.exitCode = 0;
    await runCli(command, { runtime: cancelled, stdout() {}, pollIntervalMs: 1 });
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
        () => runCli(command, { runtime: makeRuntime('completed', publication), stdout() {}, pollIntervalMs: 1 }),
        /Publicação do índice não confirmada/,
      );
    }

    // `no-uploads` is legitimate only when the job uploaded nothing (items empty).
    process.exitCode = 0;
    await runCli(command, { runtime: makeRuntime('completed', { status: 'no-uploads' }), stdout() {}, pollIntervalMs: 1 });
    assert.equal(process.exitCode, 0);

    // --execute with a runtime that exposes no finalize must fail closed, not exit 0.
    process.exitCode = 0;
    await assert.rejects(
      () => runCli(command, { runtime: makeRuntime('completed', null, false), stdout() {}, pollIntervalMs: 1 }),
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
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(first.uploaded, 2);
    assert.equal(first.skipped, 0);

    const second = await executeCommand(
      { command: 'sync', localDir: syncRoot, remoteDir: '/vps-sync' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(second.uploaded, 0);
    assert.equal(second.skipped, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
