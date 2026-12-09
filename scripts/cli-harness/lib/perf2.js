'use strict';
// Performance level 2 (express): concurrency ceiling proof at 32/64
// requested workers, a 10k-part synthetic soak with transient failures,
// definitive failure + checkpoint resume and cancel/rollback, RSS sampling
// of this harness process, and cold-spawn timing (20x) of the entrypoint.
// Methodology is declared in README.md; orchestration, TEMP disk/checkpoint
// and spawn times are measured and reported separately. No network, no
// real profile: every byte/effect stays in TEMP via injected fakes.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const {
  DESKTOP_DIR,
  ENTRYPOINT,
  loadDesktopModule,
  cleanEnv,
} = require('./paths');
const {
  RemoteStore,
  FakeSender,
  FilePartReader,
  FileCheckpointStore,
  RecordingDeleter,
  patternedBytes,
} = require('./fakes');

const {
  UploadCore,
  UploadCancelledError,
  UploadFailedError,
} = loadDesktopModule('src/cli/upload-core');

const MIB = 1024 * 1024;
const WORKER_CEILING = 16; // upload-core MAX_WORKERS (min(clampTransfers, 16))

function makeCore({ reader, sender, deleter, checkpointStore }) {
  return new UploadCore({
    reader,
    sender,
    deleter,
    checkpointStore,
    sleep: async () => {},
    random: () => 0,
    now: Date.now,
  });
}

function round2(value) {
  return Number(value.toFixed(2));
}

function summarizeTimes(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  const warm = samplesMs.slice(1);
  return {
    n: samplesMs.length,
    firstMs: Math.round(samplesMs[0]),
    meanMs: Math.round(sum / samplesMs.length),
    meanWarmMs: warm.length ? Math.round(warm.reduce((t, v) => t + v, 0) / warm.length) : null,
    p95Ms: Math.round(sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)]),
    minMs: Math.round(sorted[0]),
    maxMs: Math.round(sorted[sorted.length - 1]),
  };
}

class RssSampler {
  constructor(intervalMs = 100) {
    this.intervalMs = intervalMs;
    this.samples = [];
    this.timer = null;
  }

  start() {
    this.samples = [process.memoryUsage().rss];
    this.timer = setInterval(() => {
      this.samples.push(process.memoryUsage().rss);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.samples.push(process.memoryUsage().rss);
    const toMb = (bytes) => round2(bytes / (1024 * 1024));
    const values = this.samples.map(toMb);
    return {
      samples: values.length,
      baselineMB: values[0],
      peakMB: Math.max(...values),
      meanMB: round2(values.reduce((t, v) => t + v, 0) / values.length),
      endMB: values[values.length - 1],
    };
  }
}

async function runPerfConc(ctx) {
  const dir = path.join(ctx.tempRoot, 'perf-conc');
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source-256mib.bin');
  const totalPlainSize = 256 * MIB;
  fs.writeFileSync(sourcePath, patternedBytes(totalPlainSize));
  const contentDigest = crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
  const rows = [];
  for (const requested of [32, 64]) {
    const remote = new RemoteStore();
    const sender = new FakeSender(remote, { latencyMs: 20, retainPayload: false });
    const checkpointStore = new FileCheckpointStore(path.join(dir, 'checkpoints-c' + requested));
    const core = makeCore({
      reader: new FilePartReader(sourcePath),
      sender,
      deleter: new RecordingDeleter(remote),
      checkpointStore,
    });
    const startedAt = performance.now();
    const result = await core.uploadFile({
      checkpointKey: 'harness/perf-conc-' + requested + '.bin',
      totalPlainSize,
      contentDigest,
      partSizeMib: 1,
      concurrency: requested,
      maxAttempts: 1,
      baseDelayMs: 1,
    });
    const wallMs = performance.now() - startedAt;
    const uniqueMsgIds = new Set(result.parts.map((part) => part.msgId));
    const uniqueIndexes = new Set(result.parts.map((part) => part.partIndex));
    assert.equal(result.parts.length, 256, 'conc ' + requested + ': 256 partes exatas');
    assert.equal(uniqueMsgIds.size, 256, 'conc ' + requested + ': msgIds unicos');
    assert.equal(uniqueIndexes.size, 256, 'conc ' + requested + ': indices unicos');
    assert.equal(sender.successes.length, 256);
    assert.equal(result.retries, 0);
    assert.ok(
      sender.maxActive <= WORKER_CEILING,
      'conc ' + requested + ': teto de workers violado: maxActive=' + sender.maxActive,
    );
    assert.equal(
      sender.maxActive,
      WORKER_CEILING,
      'conc ' + requested + ': esperado saturar no teto 16, veio ' + sender.maxActive,
    );
    assert.equal(checkpointStore.has('harness/perf-conc-' + requested + '.bin'), false);
    rows.push({
      requested,
      effectiveMaxActive: sender.maxActive,
      workerCeiling: WORKER_CEILING,
      parts: result.parts.length,
      uniqueMsgIds: uniqueMsgIds.size,
      wallMs: Math.round(wallMs),
      mibPerSec: round2((totalPlainSize / MIB) / (wallMs / 1000)),
      coreElapsedMs: result.elapsedMs,
      checkpointSaves: checkpointStore.saves,
      checkpointBytesWritten: checkpointStore.bytesWritten,
    });
  }
  return {
    name: 'perf-conc',
    status: 'PASS',
    detail: 'pedidos 32/64 saturam no teto MAX_WORKERS=16 do UploadCore; contagens exatas (256/256 unicas)',
    counts: { rows },
  };
}

const SOAK_PARTS = 10000;
const SOAK_FAIL_PART = 7000;
const SOAK_CANCEL_AFTER = 300;

function soakFailuresEvery997() {
  const failures = new Map();
  for (let part = 997; part < SOAK_PARTS; part += 997) failures.set(part, 1);
  return failures;
}

async function runPerfSoak(ctx) {
  const dir = path.join(ctx.tempRoot, 'perf-soak');
  fs.mkdirSync(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source-10k-sparse.bin');
  const totalPlainSize = SOAK_PARTS * MIB;
  const prepStartedAt = performance.now();
  const fd = fs.openSync(sourcePath, 'w');
  fs.ftruncateSync(fd, totalPlainSize);
  fs.closeSync(fd);
  const prepMs = Math.round(performance.now() - prepStartedAt);
  const contentDigest = 'soak-sintetico-10k-partes-v1';
  const baseRequest = {
    totalPlainSize,
    contentDigest,
    partSizeMib: 1,
    maxAttempts: 3,
    baseDelayMs: 1,
  };
  const rss = new RssSampler(100);
  const startedAt = performance.now();
  rss.start();
  try {
    // Phase A: transient failures every 997 parts, all recovered by retry.
    const failuresA = soakFailuresEvery997();
    const remoteA = new RemoteStore();
    const storeA = new FileCheckpointStore(path.join(dir, 'checkpoints-a'));
    const senderA = new FakeSender(remoteA, {
      failuresByPart: failuresA,
      retainPayload: false,
    });
    const coreA = makeCore({
      reader: new FilePartReader(sourcePath),
      sender: senderA,
      deleter: new RecordingDeleter(remoteA),
      checkpointStore: storeA,
    });
    const phaseAStartedAt = performance.now();
    const resultA = await coreA.uploadFile({
      ...baseRequest, checkpointKey: 'harness/soak-a.bin', concurrency: 16,
    });
    const phaseAMs = Math.round(performance.now() - phaseAStartedAt);
    assert.equal(resultA.parts.length, SOAK_PARTS);
    assert.equal(resultA.retries, failuresA.size, 'cada falha transitória injeta exatamente 1 retry');
    assert.equal(new Set(resultA.parts.map((part) => part.msgId)).size, SOAK_PARTS);
    assert.equal(storeA.has('harness/soak-a.bin'), false);
    const phaseA = {
      wallMs: phaseAMs,
      retries: resultA.retries,
      parts: resultA.parts.length,
      checkpointSaves: storeA.saves,
      checkpointBytesWritten: storeA.bytesWritten,
      checkpointPeakRecordBytes: storeA.maxRecordBytes,
    };

    // Phase B: definitive failure at part 7000; checkpoint file persists.
    const remoteB = new RemoteStore();
    const deleterB = new RecordingDeleter(remoteB);
    const storeB = new FileCheckpointStore(path.join(dir, 'checkpoints-b'));
    const senderB = new FakeSender(remoteB, {
      failuresByPart: new Map([[SOAK_FAIL_PART, Infinity]]),
      retainPayload: false,
    });
    const readerB = new FilePartReader(sourcePath);
    const coreB = makeCore({
      reader: readerB, sender: senderB, deleter: deleterB, checkpointStore: storeB,
    });
    const phaseBStartedAt = performance.now();
    let errorB = null;
    try {
      await coreB.uploadFile({
        ...baseRequest, checkpointKey: 'harness/soak-b.bin', concurrency: 8, maxAttempts: 2,
      });
    } catch (caught) {
      errorB = caught;
    }
    const phaseBMs = Math.round(performance.now() - phaseBStartedAt);
    assert.ok(errorB instanceof UploadFailedError, 'fase B deve falhar definitivamente');
    assert.equal(errorB.failedPartIndex, SOAK_FAIL_PART);
    assert.equal(senderB.attemptsByPart.get(SOAK_FAIL_PART), 2);
    const completedBIndexes = new Set(errorB.completedParts.map((part) => part.partIndex));
    const checkpointFileBytesAtFailure = fs.statSync(storeB.fileFor('harness/soak-b.bin')).size;
    const savedB = await storeB.loadCheckpoint('harness/soak-b.bin');
    assert.equal(savedB.completedParts.length, completedBIndexes.size);
    assert.equal(deleterB.deletedMsgIds.length, 0, 'falha definitiva nao apaga partes enviadas');
    const phaseB = {
      wallMs: phaseBMs,
      completedBeforeFailure: completedBIndexes.size,
      checkpointFileBytesAtFailure,
      checkpointSaves: storeB.saves,
      checkpointBytesWritten: storeB.bytesWritten,
    };

    // Phase C: fresh core resumes from the persisted checkpoint file.
    const readerC = new FilePartReader(sourcePath);
    const senderC = new FakeSender(remoteB, { retainPayload: false });
    const coreC = makeCore({
      reader: readerC, sender: senderC, deleter: deleterB, checkpointStore: storeB,
    });
    const phaseCStartedAt = performance.now();
    const resultC = await coreC.uploadFile({
      ...baseRequest, checkpointKey: 'harness/soak-b.bin', concurrency: 8,
    });
    const phaseCMs = Math.round(performance.now() - phaseCStartedAt);
    assert.equal(resultC.resumedParts, completedBIndexes.size);
    assert.equal(resultC.sentParts, SOAK_PARTS - completedBIndexes.size);
    assert.equal(resultC.parts.length, SOAK_PARTS);
    assert.equal(readerC.reads.length, resultC.sentParts);
    assert.ok(readerC.reads.every((partIndex) => !completedBIndexes.has(partIndex)));
    const unionMsgIds = new Set([
      ...senderB.successes.map((entry) => entry.msgId),
      ...senderC.successes.map((entry) => entry.msgId),
    ]);
    assert.equal(unionMsgIds.size, SOAK_PARTS, 'B+C devem cobrir as 10k partes sem duplicar msgId');
    assert.equal(storeB.has('harness/soak-b.bin'), false);
    const phaseC = {
      wallMs: phaseCMs,
      resumedParts: resultC.resumedParts,
      sentParts: resultC.sentParts,
      checkpointSavesRunC: storeB.saves - phaseB.checkpointSaves,
      checkpointBytesWrittenRunC: storeB.bytesWritten - phaseB.checkpointBytesWritten,
    };

    // Phase D: explicit cancel rolls back every sent part and clears state.
    const remoteD = new RemoteStore();
    const deleterD = new RecordingDeleter(remoteD);
    const storeD = new FileCheckpointStore(path.join(dir, 'checkpoints-d'));
    const controller = new AbortController();
    let successCount = 0;
    const senderD = new FakeSender(remoteD, {
      retainPayload: false,
      onSuccess: () => {
        successCount += 1;
        if (successCount === SOAK_CANCEL_AFTER) controller.abort();
      },
    });
    const coreD = makeCore({
      reader: new FilePartReader(sourcePath),
      sender: senderD,
      deleter: deleterD,
      checkpointStore: storeD,
    });
    const phaseDStartedAt = performance.now();
    let errorD = null;
    try {
      await coreD.uploadFile({
        ...baseRequest,
        checkpointKey: 'harness/soak-d.bin',
        concurrency: 4,
        maxAttempts: 1,
        signal: controller.signal,
      });
    } catch (caught) {
      errorD = caught;
    }
    const phaseDMs = Math.round(performance.now() - phaseDStartedAt);
    assert.ok(errorD instanceof UploadCancelledError, 'fase D deve cancelar explicitamente');
    assert.ok(errorD.completedParts.length >= SOAK_CANCEL_AFTER);
    const completedDMsgIds = new Set(errorD.completedParts.map((part) => part.msgId));
    assert.equal(deleterD.deletedMsgIds.length, completedDMsgIds.size);
    assert.ok(deleterD.deletedMsgIds.every((msgId) => completedDMsgIds.has(msgId)));
    assert.equal(remoteD.messages.size, 0);
    assert.equal(storeD.has('harness/soak-d.bin'), false);
    const phaseD = {
      wallMs: phaseDMs,
      sentBeforeCancel: senderD.successes.length,
      completedAtCancel: errorD.completedParts.length,
      deletedOnRollback: deleterD.deletedMsgIds.length,
      remoteMessagesAfter: remoteD.messages.size,
    };

    const totalMs = Math.round(performance.now() - startedAt);
    return {
      name: 'perf-soak',
      status: 'PASS',
      detail: '10k partes: retries transitórios, falha definitiva+retomada por checkpoint em arquivo e cancelamento com rollback conferidos por conjuntos',
      counts: {
        parts: SOAK_PARTS,
        prepMsSparseFile: prepMs,
        totalMsPhasesAtoD: totalMs,
        phaseA,
        phaseB,
        phaseC,
        phaseD,
        rss: rss.stop(),
      },
    };
  } catch (error) {
    rss.stop();
    throw error;
  }
}

const SPAWN_REPS = 20;

function timeSpawn(args, appDataDir) {
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, [ENTRYPOINT, ...args], {
    cwd: DESKTOP_DIR,
    env: cleanEnv(appDataDir),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ms: performance.now() - startedAt, status: result.status };
}

async function runPerfSpawn(ctx) {
  const dir = path.join(ctx.tempRoot, 'perf-spawn');
  const appDataDir = path.join(dir, 'appdata');
  const dataDir = path.join(dir, 'data');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'synthetic-a');
  fs.writeFileSync(path.join(rootDir, 'sub', 'b.txt'), 'synthetic-b');

  const helpSamples = [];
  for (let rep = 0; rep < SPAWN_REPS; rep += 1) {
    const { ms, status } = timeSpawn(['--help'], appDataDir);
    assert.equal(status, 0, '--help rep ' + rep + ' deve sair 0');
    helpSamples.push(ms);
  }
  const previewSamples = [];
  const previewArgs = ['--data-dir', dataDir, 'sync-bidirectional', rootDir, '--all'];
  for (let rep = 0; rep < SPAWN_REPS; rep += 1) {
    const { ms, status } = timeSpawn(previewArgs, appDataDir);
    assert.equal(status, 1, 'preview rep ' + rep + ' deve falhar fechado (exit 1)');
    previewSamples.push(ms);
  }
  return {
    name: 'perf-spawn',
    status: 'PASS',
    detail: 'spawn real do entrypoint 20x por modo; primeira repeticao separada como fria, media/p95 sobre as 20',
    counts: {
      reps: SPAWN_REPS,
      help: summarizeTimes(helpSamples),
      previewFailClosed: summarizeTimes(previewSamples),
      previewRootUnchangedFiles: fs.readdirSync(rootDir).length,
      dataDirFiles: fs.readdirSync(dataDir).length,
    },
  };
}

module.exports = { runPerfConc, runPerfSoak, runPerfSpawn, summarizeTimes };

