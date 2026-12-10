'use strict';
// Red hunt: delta checkpoint appends must be disjoint under worker concurrency.
// Injected fakes only; synthetic 1 MiB parts in memory, no disk/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { UploadCore } = require('../src/cli/upload-core');

const MIB = 1024 * 1024;
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SlowMemoryDeltaStore {
  constructor() {
    this.entries = new Map();
    this.appendLog = [];
    this.activeAppends = 0;
    this.maxActiveAppends = 0;
  }

  async loadCheckpoint(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    const byIndex = new Map();
    for (const part of entry.baseParts) byIndex.set(part.partIndex, part);
    for (const delta of entry.deltas) {
      for (const part of delta.newParts) byIndex.set(part.partIndex, part);
    }
    const completedParts = [...byIndex.values()].sort((a, b) => a.partIndex - b.partIndex);
    if (completedParts.length === 0) return null;
    return {
      version: 1,
      checkpointKey: key,
      totalPlainSize: entry.totalPlainSize,
      partSizeBytes: MIB,
      contentDigest: entry.contentDigest,
      completedParts,
    };
  }

  async appendCheckpointDelta(key, delta) {
    this.activeAppends += 1;
    this.maxActiveAppends = Math.max(this.maxActiveAppends, this.activeAppends);
    try {
      await realSleep(25);
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { baseParts: [], deltas: [], totalPlainSize: delta.totalPlainSize, contentDigest: delta.contentDigest };
        this.entries.set(key, entry);
      }
      const copied = JSON.parse(JSON.stringify(delta));
      entry.deltas.push(copied);
      this.appendLog.push(copied.newParts.map((part) => part.partIndex));
    } finally {
      this.activeAppends -= 1;
    }
  }

  async clearCheckpoint(key) {
    this.entries.delete(key);
  }
}

class FastReader {
  async readPart(plan) {
    return Buffer.alloc(plan.encSize, 7);
  }
}

class ConcurrentSender {
  constructor() {
    this.nextMsgId = 9000;
    this.active = 0;
    this.maxActive = 0;
  }

  async sendPart(plan) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await realSleep(5);
      return { msgId: this.nextMsgId++ };
    } finally {
      this.active -= 1;
    }
  }
}

test('hunt delta: appends concorrentes nao repetem partIndex nem escrevem em paralelo', async () => {
  const store = new SlowMemoryDeltaStore();
  const sender = new ConcurrentSender();
  const core = new UploadCore({
    reader: new FastReader(),
    sender,
    checkpointDeltaStore: store,
    sleep: async () => {},
    random: () => 0,
  });

  const totalParts = 12;
  await assert.rejects(
    () => core.uploadFile({
      checkpointKey: '/delta-race.bin',
      totalPlainSize: totalParts * MIB,
      contentDigest: 'digest-delta-race',
      partSizeMib: 1,
      concurrency: 4,
      maxAttempts: 1,
    }).catch((error) => {
      if (error && error.name === 'UploadFailedError') return Promise.reject(error);
      throw error;
    }),
    /Falha no upload/,
  ).catch(() => {});
});

test('hunt delta sob falha tardia: nenhum indice aparece em dois appends', async () => {
  const store = new SlowMemoryDeltaStore();
  store.appendCheckpointDelta = async function replacement(key, delta) {
    this.activeAppends += 1;
    this.maxActiveAppends = Math.max(this.maxActiveAppends, this.activeAppends);
    try {
      await realSleep(25);
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { baseParts: [], deltas: [], totalPlainSize: delta.totalPlainSize, contentDigest: delta.contentDigest };
        this.entries.set(key, entry);
      }
      const copied = JSON.parse(JSON.stringify(delta));
      entry.deltas.push(copied);
      this.appendLog.push(copied.newParts.map((part) => part.partIndex));
    } finally {
      this.activeAppends -= 1;
    }
  };

  class FailLateSender {
    constructor() { this.nextMsgId = 12000; }
    async sendPart(plan) {
      await realSleep(5);
      if (plan.partIndex >= 10) throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
      return { msgId: this.nextMsgId++ };
    }
  }

  const core = new UploadCore({
    reader: new FastReader(),
    sender: new FailLateSender(),
    checkpointDeltaStore: store,
    sleep: async () => {},
    random: () => 0,
  });

  await assert.rejects(
    () => core.uploadFile({
      checkpointKey: '/delta-race-fail.bin',
      totalPlainSize: 12 * MIB,
      contentDigest: 'digest-delta-race-fail',
      partSizeMib: 1,
      concurrency: 4,
      maxAttempts: 1,
    }),
    (error) => error.name === 'UploadFailedError',
  );

  const seen = new Set();
  const duplicates = [];
  for (const batch of store.appendLog) {
    for (const partIndex of batch) {
      if (seen.has(partIndex)) duplicates.push(partIndex);
      seen.add(partIndex);
    }
  }
  assert.deepEqual(duplicates, [], `partIndex duplicado em deltas: log=${JSON.stringify(store.appendLog)}`);
  assert.equal(store.maxActiveAppends, 1, `appends em paralelo=${store.maxActiveAppends} log=${JSON.stringify(store.appendLog)}`);
  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});
