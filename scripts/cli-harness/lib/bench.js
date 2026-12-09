'use strict';
// Reproducible synthetic benchmark. Methodology (declared, no network):
//  - plan: pure sizing math (planLogicalParts / planTelegramSubParts) over
//    multi-GiB sizes, averaged over repeated calls; no payload allocated.
//  - upload: real UploadCore + real TEMP source file reader (positioned disk
//    reads) + file-backed checkpoint store + fake sender with fixed 20ms
//    latency that retains no payload bytes. Numbers therefore measure
//    harness-path orchestration + disk reads + checkpoint writes. They are
//    NOT comparable to Onyx's in-memory-reader numbers (256 x 1MiB, sender
//    fake 20ms) except as orchestration ceilings.
//  - sync: SyncCore.previewDryRun classification over a generated snapshot.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { loadDesktopModule } = require('./paths');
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
  planLogicalParts,
  planTelegramSubParts,
} = loadDesktopModule('src/cli/upload-core');
const { SyncJobService } = loadDesktopModule('src/cfapi/sync-jobs');
const { createSyncCore } = loadDesktopModule('src/cli/sync-core');

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function averageMs(fn, iterations) {
  const startedAt = performance.now();
  let last;
  for (let i = 0; i < iterations; i += 1) last = fn();
  return { elapsedMs: performance.now() - startedAt, result: last };
}

function benchPlans() {
  const logical = averageMs(
    () => planLogicalParts({ totalPlainSize: 2 * GIB + 3 * MIB, partSizeMib: 256 }),
    100,
  );
  const telegram = averageMs(
    () => planTelegramSubParts({ sizeBytes: Math.floor(2.5 * GIB), requestedPartSizeKib: 512 }),
    1000,
  );
  return {
    kind: 'plan',
    logicalParts2GiBPlus3MiB: logical.result.length,
    logicalAvgMs: Number((logical.elapsedMs / 100).toFixed(4)),
    telegramPartSizeBytes: telegram.result.partSizeBytes,
    telegramPartCount: telegram.result.partCount,
    telegramUpgraded: telegram.result.upgraded,
    telegramAvgMs: Number((telegram.elapsedMs / 1000).toFixed(4)),
  };
}

async function benchUploadConfig(ctx, sourcePath, totalPlainSize, concurrency) {
  const dir = path.join(ctx.tempRoot, 'bench-upload-c' + concurrency);
  const remote = new RemoteStore();
  const sender = new FakeSender(remote, { latencyMs: 20, retainPayload: false });
  const core = new UploadCore({
    reader: new FilePartReader(sourcePath),
    sender,
    deleter: new RecordingDeleter(remote),
    checkpointStore: new FileCheckpointStore(path.join(dir, 'checkpoints')),
    sleep: async () => {},
    random: () => 0,
    now: Date.now,
  });
  const startedAt = performance.now();
  const result = await core.uploadFile({
    checkpointKey: 'harness/bench-' + concurrency + '.bin',
    totalPlainSize,
    contentDigest: crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'),
    partSizeMib: 1,
    concurrency,
    maxAttempts: 1,
    baseDelayMs: 1,
  });
  const wallMs = performance.now() - startedAt;
  assert.equal(result.parts.length, 64);
  assert.equal(result.retries, 0);
  return {
    kind: 'upload',
    concurrency,
    parts: result.parts.length,
    wallMs: Math.round(wallMs),
    mibPerSec: Number(((totalPlainSize / MIB) / (wallMs / 1000)).toFixed(2)),
    coreElapsedMs: result.elapsedMs,
    maxActive: sender.maxActive,
  };
}

function benchEntry(filePath, contentHash) {
  return {
    path: filePath,
    type: 'file',
    exists: true,
    size: 128,
    mtimeMs: 1000,
    metadataKnown: true,
    contentHash,
  };
}

async function benchSyncClassification(ctx, itemCount) {
  const syncRoot = path.join(ctx.tempRoot, 'bench-sync', 'SyncRoot');
  const remoteEntries = [];
  const localEntries = [];
  const baseEntries = [];
  const probes = [];
  for (let i = 0; i < itemCount; i += 1) {
    const filePath = 'file-' + i + '.bin';
    const bucket = i % 4;
    baseEntries.push(benchEntry(filePath, 'hash-A'));
    remoteEntries.push(benchEntry(filePath, bucket === 3 ? 'hash-C' : 'hash-A'));
    localEntries.push(benchEntry(filePath, bucket === 0 ? 'hash-A' : 'hash-B'));
    probes.push({ path: filePath, exists: true, isPlaceholder: false, hydrated: false });
  }
  const snapshot = {
    syncRootPath: syncRoot,
    indexRevision: 7,
    remoteEntries,
    localEntries,
    baseEntries,
    probes,
  };
  const service = new SyncJobService({
    getSnapshot: async () => snapshot,
    uploadLocal: async () => ({ ok: true }),
    getPlaceholder: async () => null,
    hydratePlaceholder: async () => {},
  });
  const core = createSyncCore({
    runtime: {
      syncRootPath: syncRoot,
      previewDryRun: (request) => service.previewDryRun(request),
      preview: (request) => service.preview(request),
      start: (planId, planRevision) => service.start(planId, planRevision),
      getStatus: (jobId) => service.getStatus(jobId),
      cancel: (jobId) => service.cancel(jobId),
      currentRemoteVersion: async () => snapshot.indexRevision,
      close: () => service.shutdown(),
    },
    probeRootSafety: async () => 'safe-local',
  });
  try {
    const startedAt = performance.now();
    const dryRun = await core.previewDryRun({
      syncRoot, direction: 'local-to-cloud', scope: { kind: 'all' },
    });
    const wallMs = performance.now() - startedAt;
    const byStatus = {};
    for (const item of dryRun.items) byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    return {
      kind: 'sync-dryrun',
      items: dryRun.items.length,
      byStatus,
      conflicts: dryRun.conflicts.length,
      wallMs: Math.round(wallMs),
      itemsPerSec: Math.round(dryRun.items.length / (wallMs / 1000)),
    };
  } finally {
    await core.close();
  }
}

async function runBench(ctx) {
  const rows = [benchPlans()];
  const benchDir = path.join(ctx.tempRoot, 'bench-upload-src');
  fs.mkdirSync(benchDir, { recursive: true });
  const sourcePath = path.join(benchDir, 'source-64mib.bin');
  const totalPlainSize = 64 * MIB;
  fs.writeFileSync(sourcePath, patternedBytes(totalPlainSize));
  for (const concurrency of [1, 4, 8, 16]) {
    rows.push(await benchUploadConfig(ctx, sourcePath, totalPlainSize, concurrency));
  }
  rows.push(await benchSyncClassification(ctx, 2000));
  return {
    name: 'bench',
    status: 'PASS',
    counts: {
      methodology: 'disk-reader+file-checkpoint, sender fake 20ms sem reter payload; plano puro; dry-run 2000 itens',
      benchRows: rows,
    },
  };
}

module.exports = { runBench };
