'use strict';
// Injected fakes/ports for the harness. Every remote/profile effect is fake;
// every byte that flows through UploadCore readers comes from a real TEMP
// file, and checkpoints persist as real JSON files in TEMP through the
// CheckpointStorePort contract.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { sleep } = require('./paths');

/** In-memory "remote": msgId -> part bytes. Shared across core instances. */
class RemoteStore {
  constructor(firstMsgId = 5000) {
    this.messages = new Map();
    this.nextMsgId = firstMsgId;
  }

  store(payload) {
    const msgId = this.nextMsgId;
    this.nextMsgId += 1;
    this.messages.set(msgId, Buffer.from(payload));
    return msgId;
  }

  delete(msgId) {
    this.messages.delete(msgId);
  }
}

/**
 * PartSender fake with optional per-part latency and scripted failures.
 * failuresByPart: Map<partIndex, remainingFailures> (Infinity = always fail).
 */
class FakeSender {
  constructor(remote, options = {}) {
    this.remote = remote;
    this.latencyMs = options.latencyMs || 0;
    this.failuresByPart = options.failuresByPart || new Map();
    this.onSuccess = options.onSuccess || null;
    this.calls = [];
    this.successes = [];
    this.attemptsByPart = new Map();
    this.active = 0;
    this.maxActive = 0;
    this.retainPayload = options.retainPayload !== false;
  }

  async sendPart(plan, payload) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const attempts = (this.attemptsByPart.get(plan.partIndex) || 0) + 1;
    this.attemptsByPart.set(plan.partIndex, attempts);
    this.calls.push({ partIndex: plan.partIndex, payloadLength: payload.byteLength });
    try {
      if (this.latencyMs > 0) await sleep(this.latencyMs);
      const remaining = this.failuresByPart.get(plan.partIndex) || 0;
      if (remaining === Infinity || remaining > 0) {
        if (remaining !== Infinity) this.failuresByPart.set(plan.partIndex, remaining - 1);
        throw Object.assign(new Error('falha transiente na parte ' + plan.partIndex), { code: 'ECONNRESET' });
      }
      const msgId = this.retainPayload ? this.remote.store(payload) : this.remote.store(Buffer.alloc(0));
      this.successes.push({ partIndex: plan.partIndex, msgId });
      if (this.onSuccess) this.onSuccess(plan, msgId);
      return { msgId };
    } finally {
      this.active -= 1;
    }
  }
}

/** PartReader over a real TEMP source file: one positioned read per part. */
class FilePartReader {
  constructor(filePath) {
    this.filePath = filePath;
    this.reads = [];
  }

  async readPart(plan) {
    this.reads.push(plan.partIndex);
    const handle = await fs.promises.open(this.filePath, 'r');
    try {
      const buffer = Buffer.alloc(plan.encSize);
      const { bytesRead } = await handle.read(buffer, 0, plan.encSize, plan.plainStart);
      if (bytesRead !== plan.encSize) {
        throw new Error('leitura curta na parte ' + plan.partIndex + ': ' + bytesRead + '/' + plan.encSize);
      }
      return buffer;
    } finally {
      await handle.close();
    }
  }
}

function checkpointFileName(key) {
  return crypto.createHash('sha256').update(key).digest('hex') + '.json';
}

/** CheckpointStorePort backed by real JSON files (atomic tmp + rename). */
class FileCheckpointStore {
  constructor(dir) {
    this.dir = dir;
    this.saves = 0;
    this.clears = 0;
    this.bytesWritten = 0;
    this.maxRecordBytes = 0;
    fs.mkdirSync(dir, { recursive: true });
  }

  fileFor(key) {
    return path.join(this.dir, checkpointFileName(key));
  }

  has(key) {
    return fs.existsSync(this.fileFor(key));
  }

  async loadCheckpoint(key) {
    const file = this.fileFor(key);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  }

  async saveCheckpoint(key, record) {
    this.saves += 1;
    const text = JSON.stringify(record);
    const recordBytes = Buffer.byteLength(text);
    this.bytesWritten += recordBytes;
    this.maxRecordBytes = Math.max(this.maxRecordBytes, recordBytes);
    const file = this.fileFor(key);
    const tmp = file + '.tmp-' + process.pid;
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, file);
  }

  async clearCheckpoint(key) {
    this.clears += 1;
    await fs.promises.rm(this.fileFor(key), { force: true });
  }
}

/**
 * CheckpointDeltaStorePort over an append-only JSONL file per key (harness
 * adapter for the Onyx delta path): appends carry only new parts;
 * loadCheckpoint reconstructs the full record (last write wins per index).
 */
class FileDeltaCheckpointStore {
  constructor(dir) {
    this.dir = dir;
    this.appends = 0;
    this.clears = 0;
    this.bytesWritten = 0;
    this.maxAppendBytes = 0;
    fs.mkdirSync(dir, { recursive: true });
  }

  fileFor(key) {
    return path.join(this.dir, checkpointFileName(key) + '.delta.jsonl');
  }

  has(key) {
    return fs.existsSync(this.fileFor(key));
  }

  async loadCheckpoint(key) {
    const file = this.fileFor(key);
    if (!fs.existsSync(file)) return null;
    const lines = (await fs.promises.readFile(file, 'utf8')).split('\n').filter(Boolean);
    if (lines.length === 0) return null;
    let record = null;
    const byIndex = new Map();
    for (const line of lines) {
      const delta = JSON.parse(line);
      record = {
        version: 1,
        checkpointKey: delta.checkpointKey,
        totalPlainSize: delta.totalPlainSize,
        partSizeBytes: delta.partSizeBytes,
        contentDigest: delta.contentDigest,
        completedParts: [],
      };
      for (const part of delta.newParts) byIndex.set(part.partIndex, { ...part });
    }
    record.completedParts = [...byIndex.values()].sort((a, b) => a.partIndex - b.partIndex);
    return record;
  }

  async appendCheckpointDelta(key, delta) {
    this.appends += 1;
    const line = JSON.stringify(delta) + '\n';
    const lineBytes = Buffer.byteLength(line);
    this.bytesWritten += lineBytes;
    this.maxAppendBytes = Math.max(this.maxAppendBytes, lineBytes);
    await fs.promises.appendFile(this.fileFor(key), line);
  }

  async clearCheckpoint(key) {
    this.clears += 1;
    await fs.promises.rm(this.fileFor(key), { force: true });
  }
}

/**
 * Minimal HelperChildLike fake for the safe-open protocol (`--stdio-v1`).
 * Routes stdin lines to behavior hooks, mirroring the shape the real client
 * consumes (stdin/stdout/stderr streams + on('exit'|'error') + kill()).
 */
function fakeSafeOpenChild(behavior) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  const child = {
    stdin,
    stdout,
    stderr,
    killCount: 0,
    kill() {
      child.killCount += 1;
      return true;
    },
    on(event, listener) {
      (listeners[event] ??= []).push(listener);
      return child;
    },
    emitExit(code) {
      for (const listener of listeners.exit ?? []) listener(code);
    },
  };
  stdin.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('"relPath"')) behavior.onRequest?.(child);
    if (text.includes('VERIFY')) behavior.onVerify?.(child);
  });
  return child;
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Commit gate used by the safe-open flow: bytes land in `destPath + '.part'`
 * and are renamed onto `destPath` only after the stream ends cleanly (which
 * for the real helper means TELEVAULT-VERIFY ok). Any failure discards the
 * partial file and leaves `destPath` untouched.
 */
async function commitGatedStream(stream, destPath) {
  const partPath = destPath + '.part';
  const chunks = [];
  try {
    for await (const chunk of stream) chunks.push(chunk);
  } catch (error) {
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
  const body = Buffer.concat(chunks);
  await fs.promises.writeFile(partPath, body);
  await fs.promises.rename(partPath, destPath);
  return { bytes: body.length };
}

/** Patterned synthetic bytes: every MiB block carries a distinct fill byte. */
function patternedBytes(totalSize) {
  const buffer = Buffer.alloc(totalSize);
  const mib = 1024 * 1024;
  for (let offset = 0; offset < totalSize; offset += mib) {
    buffer.fill((offset / mib) % 251, offset, Math.min(totalSize, offset + mib));
  }
  return buffer;
}

/** PartDeleter fake: records msgIds and drops them from the remote store. */
class RecordingDeleter {
  constructor(remote) {
    this.remote = remote;
    this.deletedMsgIds = [];
    this.calls = 0;
  }

  async deleteParts(parts) {
    this.calls += 1;
    for (const part of parts) {
      this.deletedMsgIds.push(part.msgId);
      if (this.remote) this.remote.delete(part.msgId);
    }
  }
}

module.exports = {
  RemoteStore,
  FakeSender,
  FilePartReader,
  FileCheckpointStore,
  FileDeltaCheckpointStore,
  RecordingDeleter,
  fakeSafeOpenChild,
  collectStream,
  commitGatedStream,
  patternedBytes,
};
