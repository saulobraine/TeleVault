'use strict';
// QA da camada sync-bidirectional da CLI (Vektor): preview puro sem mutação,
// busy/start/status fail-closed, refresh remoto fail-closed sem enumerar, e
// bad-header de safe-open abortando antes do commit no core headless.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');

const { IndexStore } = require('../src/index-store');
const {
  parseCliArgs,
  executeBidirectionalSyncCommand,
  runCli,
} = require('../scripts/televault-cli');
const {
  createHeadlessRuntimeCore,
  createNativeSafeOpen,
} = require('../src/cfapi/sync-headless-runtime');

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotDir(rootDir) {
  const snapshot = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const stat = fs.statSync(full);
        snapshot.set(path.relative(rootDir, full), {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      }
    }
  };
  walk(rootDir);
  return snapshot;
}

const safeLocalProbe = async () => 'safe-local';

function countingRuntime(overrides = {}) {
  const calls = [];
  const runtime = {
    calls,
    syncRootPath: overrides.syncRootPath,
    async close() { calls.push(['close']); },
    async previewDryRun(request) {
      calls.push(['previewDryRun', request]);
      if (overrides.previewDryRunError) throw overrides.previewDryRunError;
      if (overrides.previewDryRunResult) return overrides.previewDryRunResult;
      return { status: 'ready', items: [{ path: 'a.txt', status: 'upload-eligible', reason: 'changed' }] };
    },
    async preview(request) {
      calls.push(['preview', request]);
      if (overrides.previewResult) return overrides.previewResult;
      return {
        status: 'ready', planId: 'plan', planRevision: 1, expiresAt: Date.now() + 60000,
        direction: request.direction, scope: request.scope, hydrate: request.hydrate === true,
        eligibleItems: 1, eligibleBytes: 10,
        plan: {
          version: 1, direction: request.direction, scope: request.scope, hydrate: request.hydrate === true,
          syncRootPath: runtime.syncRootPath, indexRevision: 7, placeholderCreateAtomic: false,
          scopeFingerprint: '[]', scopeMembers: [], items: [],
        },
      };
    },
    async start(planId, revision) {
      calls.push(['start', planId, revision]);
      if (overrides.startResult) return overrides.startResult;
      return { status: 'started', jobId: 'job' };
    },
    getStatus(jobId) {
      calls.push(['getStatus', jobId]);
      if (overrides.getStatus) return overrides.getStatus(jobId);
      return {
        jobId, state: 'completed', currentPath: null,
        finishedItems: 1, totalItems: 1, bytesDone: 1, bytesTotal: 1,
        items: [{ path: 'a.txt', state: 'done' }],
      };
    },
    cancel(jobId) { calls.push(['cancel', jobId]); return null; },
    async currentRemoteVersion() { return 7; },
    async finalize() {
      calls.push(['finalize']);
      return { status: 'published', msgId: 42, touchedPaths: ['/a.txt'] };
    },
  };
  return runtime;
}

function callOps(runtime) {
  return runtime.calls.map(([op]) => op);
}

test('preview bidirecional é puro: snapshot da raiz idêntico e só previewDryRun é chamado', async () => {
  const dir = makeTemp('tv-cli-qa-preview-pure-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(rootDir, 'sub', 'b.txt'), 'bravo');
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, 'a.txt']);
    const runtime = countingRuntime({ syncRootPath: command.syncRoot });
    const before = snapshotDir(rootDir);
    const result = await executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {} });
    assert.equal(result.mode, 'preview');
    assert.deepEqual(callOps(runtime), ['previewDryRun']);
    assert.deepEqual(runtime.calls[0][1], command.request);
    assert.deepEqual(snapshotDir(rootDir), before, 'o preview não pode mutar nenhum arquivo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCli preview via factory: raiz canônica 1x, close 1x, exit 0 com JSON mode=preview', async () => {
  const dir = makeTemp('tv-cli-qa-factory-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  const originalExitCode = process.exitCode;
  let factoryRoot = null;
  let runtimeRef = null;
  try {
    process.exitCode = 0;
    const lines = [];
    await runCli(['sync-bidirectional', rootDir, 'a.txt'], {
      probeRootSafety: safeLocalProbe,
      stdout: (line) => lines.push(line),
      async createRuntime(root) {
        factoryRoot = root;
        runtimeRef = countingRuntime({ syncRootPath: root });
        return runtimeRef;
      },
    });
    assert.equal(factoryRoot, path.resolve(rootDir));
    assert.equal(process.exitCode, 0);
    assert.deepEqual(callOps(runtimeRef), ['previewDryRun', 'close']);
    assert.equal(JSON.parse(lines[0]).mode, 'preview');
  } finally {
    process.exitCode = originalExitCode;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preview com itens conflict continua informativo com exit 0 (só --execute falha)', async () => {
  const dir = makeTemp('tv-cli-qa-preview-conflict-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = 0;
    const runtime = countingRuntime({
      syncRootPath: path.resolve(rootDir),
      previewDryRunResult: {
        status: 'ready',
        items: [{ path: 'a.txt', status: 'conflict', reason: 'diverged' }],
      },
    });
    const lines = [];
    await runCli(['sync-bidirectional', rootDir, 'a.txt'], {
      probeRootSafety: safeLocalProbe,
      runtime,
      stdout: (line) => lines.push(JSON.parse(line)),
    });
    assert.equal(process.exitCode, 0, 'preview não executa nada; conflito é só classificação');
    assert.equal(lines[0].items[0].status, 'conflict');
    assert.ok(!callOps(runtime).includes('start'));
    assert.ok(!callOps(runtime).includes('finalize'));
  } finally {
    process.exitCode = originalExitCode;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('previewDryRun busy rejeita ocupado e nunca chama start/finalize', async () => {
  const dir = makeTemp('tv-cli-qa-busy-dry-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, 'a.txt']);
    const runtime = countingRuntime({
      syncRootPath: command.syncRoot,
      previewDryRunResult: { status: 'busy' },
    });
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {} }),
      /ocupado/,
    );
    assert.deepEqual(callOps(runtime), ['previewDryRun']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preview executivo busy rejeita ocupado e nunca chama start', async () => {
  const dir = makeTemp('tv-cli-qa-busy-exec-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, '--all', '--execute']);
    const runtime = countingRuntime({
      syncRootPath: command.syncRoot,
      previewResult: { status: 'busy' },
    });
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {} }),
      /ocupado/,
    );
    assert.deepEqual(callOps(runtime), ['preview']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start não-started rejeita sem polling e sem finalize', async () => {
  const dir = makeTemp('tv-cli-qa-start-busy-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, '--all', '--execute']);
    const runtime = countingRuntime({
      syncRootPath: command.syncRoot,
      startResult: { status: 'busy' },
    });
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {}, pollIntervalMs: 1 }),
      /ocupado/,
    );
    assert.deepEqual(callOps(runtime), ['preview', 'start']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getStatus que some no poll rejeita fail-closed sem finalize', async () => {
  const dir = makeTemp('tv-cli-qa-status-null-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, '--all', '--execute']);
    const runtime = countingRuntime({
      syncRootPath: command.syncRoot,
      getStatus: () => null,
    });
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout() {}, pollIntervalMs: 1 }),
      /desapareceu/,
    );
    assert.deepEqual(callOps(runtime), ['preview', 'start', 'getStatus']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('falha no refresh remoto do preview propaga sem tocar start/finalize e sem stdout', async () => {
  const dir = makeTemp('tv-cli-qa-refresh-fail-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  try {
    const command = parseCliArgs(['sync-bidirectional', rootDir, 'a.txt']);
    const runtime = countingRuntime({
      syncRootPath: command.syncRoot,
      previewDryRunError: new Error('remote-refresh-failed'),
    });
    const lines = [];
    await assert.rejects(
      () => executeBidirectionalSyncCommand(command, { probeRootSafety: safeLocalProbe, runtime, stdout: (line) => lines.push(line) }),
      /remote-refresh-failed/,
    );
    assert.deepEqual(callOps(runtime), ['previewDryRun']);
    assert.deepEqual(lines, [], 'nada pode ser impresso como sucesso');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Core headless com fakes (builder mínimo espelhando o contrato de deps) ---

const CORE_ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';

function coreFakeTelegram(initial, options = {}) {
  const calls = { find: [], backup: [] };
  return {
    calls,
    async findLatestIndex(knownMsgId) {
      calls.find.push(knownMsgId);
      if (options.findError) throw options.findError;
      if (!initial) return null;
      if (knownMsgId && knownMsgId === initial.msgId) return { msgId: initial.msgId, same: true };
      return { msgId: initial.msgId, data: initial.json };
    },
    async backupIndex(json) {
      calls.backup.push({ rev: json.rev });
      return 999;
    },
    async disconnect() {},
  };
}

function coreWith(overrides) {
  const dir = makeTemp('tv-cli-qa-core-');
  const index = new IndexStore(path.join(dir, 'i.json'));
  const runtime = createHeadlessRuntimeCore({
    syncRoot: CORE_ROOT,
    tempDir: dir,
    masterKey: Buffer.alloc(32, 7),
    index,
    baseJson: { nodes: [], meta: {} },
    localJson: { nodes: [], meta: {} },
    telegram: overrides.telegram,
    lstat: overrides.lstat ?? (async () => ({
      isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false,
      dev: 1, ino: 2, size: 0, mtimeMs: 0,
    })),
    scanLocal: overrides.scanLocal ?? (async () => []),
    openRegularFile: overrides.openRegularFile ?? (async () => ({
      stream: new Readable({ read() { this.push(null); } }),
      size: 0,
      verifyUnchanged: async () => true,
    })),
    put: overrides.put ?? (async () => {}),
    disposeResources: overrides.disposeResources ?? (async () => {}),
    allowUploads: true,
    rootIdentity: overrides.rootIdentity === undefined ? { dev: 1, ino: 2 } : overrides.rootIdentity,
    log: () => {},
  });
  return { runtime, index, dir };
}

async function waitForJobTerminal(runtime, jobId) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = runtime.getStatus(jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${jobId} never reached a terminal state`);
}

test('core: refresh remoto que lança aborta o preview sem enumerar arquivos locais', async () => {
  const telegram = coreFakeTelegram(null, { findError: new Error('remote-refresh-failed') });
  let scanCalls = 0;
  let putCalls = 0;
  const { runtime, dir } = coreWith({
    telegram,
    scanLocal: async () => { scanCalls++; return []; },
    put: async () => { putCalls++; },
  });
  try {
    await assert.rejects(
      () => runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      /remote-refresh-failed/,
    );
    assert.equal(scanCalls, 0, 'sem refresh remoto, nada pode ser enumerado');
    assert.equal(putCalls, 0);
    assert.equal(telegram.calls.find.length, 1);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('core: identidade de raiz divergente aborta sem ler remoto nem enumerar', async () => {
  const telegram = coreFakeTelegram({ msgId: 10, json: { rev: 1, nodes: [], meta: {} } });
  let scanCalls = 0;
  const { runtime, dir } = coreWith({
    telegram,
    rootIdentity: { dev: 9, ino: 9 },
    scanLocal: async () => { scanCalls++; return []; },
  });
  try {
    await assert.rejects(
      () => runtime.previewDryRun({ direction: 'local-to-cloud', scope: { kind: 'all' } }),
      (error) => error.code === 'headless-sync-root-identity-changed',
    );
    assert.equal(scanCalls, 0, 'sem safe-local confirmado, não enumera');
    assert.equal(telegram.calls.find.length, 0, 'sem safe-local confirmado, não lê o remoto');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function badHeaderChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  stdin.on('data', (chunk) => {
    if (chunk.toString('utf8').includes('"relPath"')) stdout.write(Buffer.from('not-json\n'));
  });
  return {
    stdin, stdout, stderr,
    kill() { return true; },
    on(event, listener) { (listeners[event] ??= []).push(listener); return this; },
  };
}

test('core: helper safe-open com bad-header aborta o job antes de PUT e commit', async () => {
  const telegram = coreFakeTelegram({ msgId: 80, json: { rev: 1, nodes: [], meta: {} } });
  const safeOpen = createNativeSafeOpen({
    helperPath: 'fake-helper.exe',
    existsSync: () => true,
    spawnImpl: () => badHeaderChild(),
  });
  let putCalls = 0;
  const { runtime, index, dir } = coreWith({
    telegram,
    scanLocal: async () => [{ path: 'blocked.bin', abs: path.join(CORE_ROOT, 'blocked.bin'), size: 5, mtimeMs: 5 }],
    openRegularFile: (absPath) => safeOpen(CORE_ROOT, absPath),
    put: async () => { putCalls++; },
  });
  try {
    const preview = await runtime.preview({
      direction: 'local-to-cloud',
      scope: { kind: 'selected', paths: ['/blocked.bin'] },
    });
    const started = await runtime.start(preview.planId, preview.planRevision);
    const job = await waitForJobTerminal(runtime, started.jobId);
    const item = job.items.find((candidate) => candidate.path === 'blocked.bin');
    assert.equal(item.state, 'failed');
    assert.equal(putCalls, 0, 'bad-header aborta antes de qualquer PUT');
    assert.equal(index.get('/blocked.bin'), null, 'bad-header aborta antes do commit no índice');
    assert.equal((await runtime.finalize()).status, 'no-uploads');
    assert.equal(telegram.calls.backup.length, 0);
    assert.equal(item.error, 'headless-safe-open-capability-unavailable');
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
