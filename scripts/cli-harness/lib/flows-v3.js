'use strict';
// Harness v3: the landed native safe-open producer binary
// (vendor/televault-safe-open/televault-safe-open-helper.exe) exercised for
// real — resolver without TELEVAULT_SAFE_OPEN_HELPER, real --stdio-v1 opens
// of synthetic TEMP files through the TS client, wrong-argv exit 2, an
// entrypoint --execute start over a fake runtime whose upload leg uses the
// real resolved helper, and the 2k reduced-soak A/B of the Onyx checkpoint
// delta (full-record store vs delta store) since the delta landed in tree.
// No network, no real profile; synthetic TEMP files only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const {
  DESKTOP_DIR,
  ENTRYPOINT,
  loadDesktopModule,
} = require('./paths');
const {
  RemoteStore,
  FakeSender,
  FilePartReader,
  FileCheckpointStore,
  FileDeltaCheckpointStore,
  RecordingDeleter,
  commitGatedStream,
} = require('./fakes');

const {
  openSafeFileViaHelper,
  SafeOpenHelperUnavailableError,
} = loadDesktopModule('src/cfapi/safe-open-helper-client');
const { createNativeSafeOpen } = loadDesktopModule('src/cfapi/sync-headless-runtime');
const {
  resolveSafeOpenHelperPath,
  runCli,
} = loadDesktopModule('scripts/televault-cli');
const { UploadCore, UploadFailedError } = loadDesktopModule('src/cli/upload-core');

const MIB = 1024 * 1024;
const HELPER_ENV = 'TELEVAULT_SAFE_OPEN_HELPER';

function expectedVendorHelper() {
  const name = process.platform === 'win32'
    ? 'televault-safe-open-helper.exe'
    : 'televault-safe-open-helper';
  return path.join(DESKTOP_DIR, 'vendor', 'televault-safe-open', name);
}

function withHelperEnvRemoved(fn) {
  const previous = process.env[HELPER_ENV];
  delete process.env[HELPER_ENV];
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[HELPER_ENV];
    else process.env[HELPER_ENV] = previous;
  }
}

/** Real spawnImpl that counts spawns and optionally rewrites argv. */
function countingRealSpawn(counter, rewriteArgs) {
  return (cmd, args) => {
    counter.spawns += 1;
    counter.lastCmd = cmd;
    const finalArgs = rewriteArgs ? rewriteArgs(args) : args;
    counter.lastArgs = [...finalArgs];
    return spawn(cmd, finalArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  };
}

async function openViaRealHelper({ root, file, dest, rewriteArgs }) {
  const counter = { spawns: 0, lastCmd: null, lastArgs: null };
  const resolved = withHelperEnvRemoved(() => resolveSafeOpenHelperPath({}));
  const safeOpen = createNativeSafeOpen({
    helperPath: resolved,
    timeoutMs: 30000,
    spawnImpl: countingRealSpawn(counter, rewriteArgs),
  });
  const canonicalRoot = fs.realpathSync(root);
  const opened = await safeOpen(canonicalRoot, file);
  const committed = await commitGatedStream(opened.stream, dest);
  const verified = await opened.verifyUnchanged();
  return { resolved, counter, committed, verified, size: opened.size };
}

async function runV3ResolverRealHelper(ctx) {
  const dir = path.join(ctx.tempRoot, 'v3-resolver');
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const content = Buffer.from('v3-synthetic-safe-open-content\n'.repeat(64));
  const file = path.join(root, 'docs', 'a.txt');
  fs.writeFileSync(file, content);

  const resolved = withHelperEnvRemoved(() => resolveSafeOpenHelperPath({}));
  const expected = expectedVendorHelper();
  assert.equal(resolved, expected, 'resolver sem env deve cair no vendor versionado');
  assert.ok(fs.existsSync(resolved) && fs.statSync(resolved).isFile());
  const stat = fs.statSync(resolved);

  // Bogus relative env values fall through to the vendor candidate too.
  const resolvedBogusEnv = resolveSafeOpenHelperPath({ [HELPER_ENV]: 'relative/nope.exe' });
  assert.equal(resolvedBogusEnv, expected);

  const dest = path.join(dir, 'committed-a.txt');
  const opened = await openViaRealHelper({ root, file, dest });
  assert.equal(opened.counter.spawns, 1, 'helper real deve ser spawnado exatamente 1x');
  assert.deepEqual(opened.counter.lastArgs, ['--stdio-v1']);
  assert.equal(opened.counter.lastCmd, expected);
  assert.equal(opened.verified, true);
  assert.equal(opened.committed.bytes, content.length);
  assert.equal(fs.readFileSync(dest).compare(content), 0);
  return {
    name: 'v3-resolver-real-helper',
    status: 'PASS',
    detail: 'resolver sem TELEVAULT_SAFE_OPEN_HELPER encontra o binario versionado; open real --stdio-v1 com VERIFY ok commita os bytes sinteticos',
    counts: {
      resolvedHelper: path.relative(DESKTOP_DIR, resolved),
      helperBytes: stat.size,
      helperModified: stat.mtime.toISOString(),
      envHelperPresentInProcess: HELPER_ENV in process.env,
      spawns: opened.counter.spawns,
      spawnArgs: opened.counter.lastArgs,
      bytesCommitted: opened.committed.bytes,
      verified: opened.verified,
    },
  };
}

async function runV3WrongArgv(ctx) {
  const dir = path.join(ctx.tempRoot, 'v3-wrong-argv');
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const file = path.join(root, 'docs', 'a.txt');
  fs.writeFileSync(file, 'synthetic');
  const helper = expectedVendorHelper();

  const direct = spawnSync(helper, ['--bogus'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(direct.status, 2, 'helper real com argv errado deve sair 2');
  assert.match(direct.stderr || '', /TELEVAULT-VERIFY fail:/);

  const dest = path.join(dir, 'must-not-commit.txt');
  const canonicalRoot = fs.realpathSync(root);
  const counter = { spawns: 0, lastCmd: null, lastArgs: null };
  let clientError = null;
  // Measured defect: after the typed rejection, a second fail() destroys the
  // body Readable with no listener attached (it was never handed to a caller),
  // which crashes the host process with an unhandled EVERIFYFAILED. Capture
  // it here so the runner survives to report it by name instead of dying.
  const crashes = [];
  const onUncaught = (error) => { crashes.push(error); };
  process.on('uncaughtException', onUncaught);
  try {
    const opened = await openSafeFileViaHelper({
      helperPath: helper,
      canonicalRoot,
      timeoutMs: 30000,
      spawnImpl: countingRealSpawn(counter, () => ['--bogus']),
    }, file);
    await commitGatedStream(opened.stream, dest);
  } catch (caught) {
    clientError = caught;
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 300));
    process.removeListener('uncaughtException', onUncaught);
  }
  assert.ok(
    clientError instanceof SafeOpenHelperUnavailableError,
    'cliente TS deve rejeitar tipado com argv errado, veio: ' + clientError,
  );
  assert.equal(fs.existsSync(dest), false, 'argv errado nunca commita');
  assert.equal(fs.existsSync(dest + '.part'), false);
  const counts = {
    directExitCode: direct.status,
    directStderrFirstLine: (direct.stderr || '').trim().split(/\r?\n/)[0],
    clientError: clientError.message,
    clientErrorCode: clientError.code,
    spawns: counter.spawns,
    rewrittenArgs: counter.lastArgs,
    committed: false,
    doubleFailCrashObserved: crashes.length > 0,
    crashMessage: crashes.length ? crashes[0].message : null,
  };
  if (crashes.length > 0) {
    return {
      name: 'v3-wrong-argv',
      status: 'FAIL-EXPECTED',
      defect: 'DEFECT-SAFEOPEN-DOUBLE-FAIL-CRASH',
      detail: 'rejeicao tipada correta, mas o segundo fail() do cliente destroi o Readable sem listener e derruba o processo (EVERIFYFAILED nao tratado)',
      counts,
    };
  }
  return {
    name: 'v3-wrong-argv',
    status: 'PASS',
    detail: 'binario real com argv errado: exit 2 direto e rejeicao tipada pelo cliente TS, sem commit',
    counts,
  };
}

function makeFakeRuntimeWithRealHelper({ syncRoot, sourceFile, destFile, resolvedHelper }) {
  let state = 'queued';
  let jobId = null;
  const counter = { spawns: 0, lastCmd: null, lastArgs: null };
  const snapshot = (snapshotState) => ({
    jobId: jobId || 'v3-job',
    planId: 'v3-plan',
    planRevision: 1,
    direction: 'local-to-cloud',
    scope: { kind: 'all' },
    state: snapshotState,
    createdAt: 1,
    updatedAt: 2,
    currentPath: 'a.txt',
    totalItems: 1,
    finishedItems: snapshotState === 'completed' ? 1 : 0,
    bytesDone: snapshotState === 'completed' ? fs.statSync(sourceFile).size : 0,
    bytesTotal: fs.statSync(sourceFile).size,
    stalePaths: [],
    items: [{
      path: 'a.txt',
      direction: 'local-to-cloud',
      planStatus: 'upload-eligible',
      state: snapshotState === 'completed' ? 'done' : 'running',
      reason: 'v3-real-helper',
      attempts: 1,
      bytesDone: snapshotState === 'completed' ? fs.statSync(sourceFile).size : 0,
      bytesTotal: fs.statSync(sourceFile).size,
    }],
  });
  return {
    syncRootPath: syncRoot,
    counter,
    async previewDryRun() {
      return { status: 'ready', items: [{ path: 'a.txt', status: 'upload-eligible', reason: 'v3' }] };
    },
    async preview() {
      const size = fs.statSync(sourceFile).size;
      // Full proven plan: the entrypoint wraps this runtime in SyncCore and
      // blocks start unless plan+expiresAt+currentRemoteVersion line up.
      return {
        status: 'ready',
        planId: 'v3-plan',
        planRevision: 1,
        expiresAt: Date.now() + 60000,
        direction: 'local-to-cloud',
        scope: { kind: 'all' },
        hydrate: false,
        eligibleItems: 1,
        eligibleBytes: size,
        plan: {
          version: 1,
          direction: 'local-to-cloud',
          scope: { kind: 'all' },
          hydrate: false,
          syncRootPath: syncRoot,
          indexRevision: 7,
          placeholderCreateAtomic: false,
          scopeFingerprint: '[]',
          scopeMembers: [],
          items: [{
            path: 'a.txt',
            type: 'file',
            status: 'upload-eligible',
            reason: 'v3-real-helper',
            size,
            snapshot: {
              remoteFingerprint: 'remote-fp',
              remoteVersion: '7',
              localIndexVersion: '7',
              localFingerprint: 'local-fp',
              baseFingerprint: 'base-fp',
              probe: 'exists=1;placeholder=0',
            },
          }],
        },
      };
    },
    async currentRemoteVersion() { return 7; },
    async start(planId, planRevision) {
      assert.equal(planId, 'v3-plan');
      assert.equal(planRevision, 1);
      jobId = 'v3-job';
      state = 'running';
      const safeOpen = createNativeSafeOpen({
        helperPath: resolvedHelper,
        timeoutMs: 30000,
        spawnImpl: countingRealSpawn(counter),
      });
      const opened = await safeOpen(fs.realpathSync(syncRoot), sourceFile);
      await commitGatedStream(opened.stream, destFile);
      assert.equal(await opened.verifyUnchanged(), true);
      state = 'completed';
      return { status: 'started', jobId };
    },
    getStatus() { return snapshot(state); },
    cancel() { return snapshot('cancelling'); },
    async finalize() { return { status: 'published', msgId: 424242, touchedPaths: ['a.txt'] }; },
    async close() {},
  };
}

async function runV3SpawnStart(ctx) {
  const dir = path.join(ctx.tempRoot, 'v3-spawn-start');
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, { recursive: true });
  const content = Buffer.from('v3-start-synthetic-file\n'.repeat(32));
  const sourceFile = path.join(root, 'a.txt');
  const destFile = path.join(dir, 'committed-start.txt');
  fs.writeFileSync(sourceFile, content);
  const canonicalRoot = fs.realpathSync(root);
  const resolvedHelper = withHelperEnvRemoved(() => resolveSafeOpenHelperPath({}));
  assert.equal(resolvedHelper, expectedVendorHelper());

  const fake = makeFakeRuntimeWithRealHelper({
    syncRoot: canonicalRoot, sourceFile, destFile, resolvedHelper,
  });
  const stdoutLines = [];
  const previousExitCode = process.exitCode;
  try {
    const cliOptions = {
      runtime: fake,
      pollIntervalMs: 10,
      probeRootSafety: async () => 'safe-local',
      stdout: (line) => stdoutLines.push(line),
    };
    await runCli(['sync-bidirectional', canonicalRoot, '--all'], cliOptions);
    assert.equal(fake.counter.spawns, 0, 'preview nunca spawna o helper');
    await runCli(['sync-bidirectional', canonicalRoot, '--all', '--execute'], cliOptions);
  } finally {
    process.exitCode = previousExitCode;
  }
  assert.equal(fake.counter.spawns, 1, 'start deve spawnar o helper real 1x');
  assert.deepEqual(fake.counter.lastArgs, ['--stdio-v1']);
  assert.equal(fs.readFileSync(destFile).compare(content), 0);
  const parsedLines = stdoutLines.map((line) => JSON.parse(line));
  const resultLine = parsedLines.find((line) => line.mode === 'result');
  assert.equal(resultLine.state, 'completed');
  assert.equal(resultLine.publication.status, 'published');
  return {
    name: 'v3-spawn-start',
    status: 'PASS',
    detail: 'entrypoint real (preview+execute) sobre runtime fake cuja perna de upload usa o helper real resolvido sem env; publicacao published validada',
    counts: {
      previewSpawns: 0,
      startSpawns: fake.counter.spawns,
      spawnArgs: fake.counter.lastArgs,
      bytesCommitted: content.length,
      finalState: resultLine.state,
      publication: resultLine.publication,
      envHelperPresentInProcess: HELPER_ENV in process.env,
    },
  };
}

const DELTA_SOAK_PARTS = 2000;
const DELTA_FAIL_PART = 1500;
// perf2 phase A measured 3,503,946,995 bytes over 10,000 full-record saves;
// quadratic fit predicts ~(2000/10000)^2 of that at 2000 parts.
const PERF2_FIT_OLD_2000_BYTES = Math.round(3503946995 * (DELTA_SOAK_PARTS / 10000) ** 2);

function makeDeltaCore({ reader, sender, deleter, checkpointStore, checkpointDeltaStore }) {
  return new UploadCore({
    reader,
    sender,
    deleter,
    checkpointDeltaStore,
    checkpointStore,
    sleep: async () => {},
    random: () => 0,
    now: Date.now,
  });
}

async function runDeltaUpload({ sourcePath, totalPlainSize, store, deltaStore, sender, key }) {
  const remote = new RemoteStore();
  const core = makeDeltaCore({
    reader: new FilePartReader(sourcePath),
    sender: sender || new FakeSender(remote, { retainPayload: false }),
    deleter: new RecordingDeleter(remote),
    checkpointStore: store,
    checkpointDeltaStore: deltaStore,
  });
  const startedAt = performance.now();
  const result = await core.uploadFile({
    checkpointKey: key,
    totalPlainSize,
    contentDigest: 'v3-delta-2000-v1',
    partSizeMib: 1,
    concurrency: 16,
    maxAttempts: 1,
    baseDelayMs: 1,
  });
  return { result, wallMs: Math.round(performance.now() - startedAt) };
}

async function runV3SoakDelta(ctx) {
  const dir = path.join(ctx.tempRoot, 'v3-soak-delta');
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source-2k-sparse.bin');
  const totalPlainSize = DELTA_SOAK_PARTS * MIB;
  const fd = fs.openSync(sourcePath, 'w');
  fs.ftruncateSync(fd, totalPlainSize);
  fs.closeSync(fd);

  // OLD path: full-record checkpoint store (perf2 baseline), re-measured at 2k.
  const oldStore = new FileCheckpointStore(path.join(dir, 'checkpoints-old'));
  const oldRun = await runDeltaUpload({
    sourcePath, totalPlainSize, store: oldStore, key: 'harness/v3-old.bin',
  });
  assert.equal(oldRun.result.parts.length, DELTA_SOAK_PARTS);
  const oldPath = {
    wallMs: oldRun.wallMs,
    saves: oldStore.saves,
    bytesWritten: oldStore.bytesWritten,
    peakRecordBytes: oldStore.maxRecordBytes,
  };

  // NEW path: Onyx delta store appended per part, same source/parts/sender.
  const newStore = new FileDeltaCheckpointStore(path.join(dir, 'checkpoints-new'));
  const newRun = await runDeltaUpload({
    sourcePath, totalPlainSize, deltaStore: newStore, key: 'harness/v3-new.bin',
  });
  assert.equal(newRun.result.parts.length, DELTA_SOAK_PARTS);
  assert.equal(newStore.appends, DELTA_SOAK_PARTS);
  const newPath = {
    wallMs: newRun.wallMs,
    appends: newStore.appends,
    bytesWritten: newStore.bytesWritten,
    maxAppendBytes: newStore.maxAppendBytes,
  };
  assert.ok(
    newPath.bytesWritten < oldPath.bytesWritten,
    'delta deve escrever menos que o full-record: ' + newPath.bytesWritten + ' vs ' + oldPath.bytesWritten,
  );

  // NEW resume proof: definitive failure, reconstruction from appends, resume.
  const resumeStore = new FileDeltaCheckpointStore(path.join(dir, 'checkpoints-resume'));
  const remoteFail = new RemoteStore();
  const failingCore = makeDeltaCore({
    reader: new FilePartReader(sourcePath),
    sender: new FakeSender(remoteFail, {
      failuresByPart: new Map([[DELTA_FAIL_PART, Infinity]]),
      retainPayload: false,
    }),
    deleter: new RecordingDeleter(remoteFail),
    checkpointDeltaStore: resumeStore,
  });
  let failError = null;
  try {
    await failingCore.uploadFile({
      checkpointKey: 'harness/v3-resume.bin',
      totalPlainSize,
      contentDigest: 'v3-delta-2000-v1',
      partSizeMib: 1,
      concurrency: 8,
      maxAttempts: 1,
      baseDelayMs: 1,
    });
  } catch (caught) {
    failError = caught;
  }
  assert.ok(failError instanceof UploadFailedError);
  assert.equal(failError.failedPartIndex, DELTA_FAIL_PART);
  const reconstructed = await resumeStore.loadCheckpoint('harness/v3-resume.bin');
  assert.equal(reconstructed.completedParts.length, failError.completedParts.length);
  const resumeRun = await runDeltaUpload({
    sourcePath, totalPlainSize, deltaStore: resumeStore, key: 'harness/v3-resume.bin',
  });
  assert.equal(resumeRun.result.resumedParts, reconstructed.completedParts.length);
  assert.equal(resumeRun.result.parts.length, DELTA_SOAK_PARTS);
  assert.equal(resumeStore.has('harness/v3-resume.bin'), false);

  return {
    name: 'v3-soak-delta',
    status: 'PASS',
    detail: 'delta do Onyx presente na arvore: A/B 2k full-record vs delta append-only + retomada reconstruida dos appends',
    counts: {
      parts: DELTA_SOAK_PARTS,
      oldFullRecord: oldPath,
      newDelta: newPath,
      bytesRatioNewOverOld: Number((newPath.bytesWritten / oldPath.bytesWritten).toFixed(5)),
      perf2QuadraticFitOld2000Bytes: PERF2_FIT_OLD_2000_BYTES,
      measuredOldVsFit: Number((oldPath.bytesWritten / PERF2_FIT_OLD_2000_BYTES).toFixed(3)),
      resume: {
        completedBeforeFailure: reconstructed.completedParts.length,
        resumedParts: resumeRun.result.resumedParts,
        sentOnResume: resumeRun.result.sentParts,
        wallMs: resumeRun.wallMs,
      },
    },
  };
}

module.exports = {
  runV3ResolverRealHelper,
  runV3WrongArgv,
  runV3SpawnStart,
  runV3SoakDelta,
};


