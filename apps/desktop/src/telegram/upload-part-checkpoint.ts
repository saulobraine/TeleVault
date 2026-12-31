'use strict';
// Intra-message upload part checkpoint store for large Telegram uploads (>= 10 MiB).
// Records are authenticated: HMAC-SHA256 under a HKDF-derived checkpoint key,
// verified on every load; invalid or legacy records are discarded fail-closed.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');
import { CheckpointKeyUnavailableError } from './part-checkpoint-key';
import type { PartCheckpointKeyProvider } from './part-checkpoint-key';

export const LARGE_MESSAGE_THRESHOLD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_FLUSH_PART_INTERVAL = 1;
export const DEFAULT_FLUSH_TIME_MS = 1000;

const MAC_BYTES = 32;
const ALLOWED_RECORD_FIELDS = new Set([
  'v', 'kid', 'fileId', 'totalParts', 'partBytes', 'completedParts',
  'contentSha256', 'ownerId', 'dcId', 'updatedAt', 'mac',
]);

/** Persisted intra-message checkpoint payload (authenticated v2). */
export interface UploadPartCheckpoint {
  v: 2;
  kid: string;
  fileId: string;
  totalParts: number;
  partBytes: number;
  completedParts: number[];
  contentSha256: string;
  ownerId?: string;
  dcId?: number;
  updatedAt: number;
  mac: string;
}

/** Unsigned fields accepted by {@link UploadPartCheckpointStore.save}. */
export interface PartCheckpointDraft {
  v: 2;
  fileId: string;
  totalParts: number;
  partBytes: number;
  completedParts: number[];
  contentSha256: string;
  ownerId?: string;
  dcId?: number;
  updatedAt: number;
}

/** Target metadata validated before resuming an intra-message upload. */
export interface PartCheckpointTarget {
  fileId: string;
  totalParts: number;
  partBytes: number;
  contentSha256: string;
  ownerId?: string;
  dcId?: number;
}

/** Result of a resume attempt; `rejected` means a stored record existed but was discarded. */
export interface PartResumeOutcome {
  completedParts: Set<number>;
  rejected: boolean;
}

/** Options for {@link UploadPartCheckpointStore}. */
export interface UploadPartCheckpointOptions {
  flushPartInterval?: number;
  flushTimeMs?: number;
  now?: () => number;
  keyProvider?: PartCheckpointKeyProvider;
  log?: (message: string) => void;
}

/** Stateful batching tracker for completed parts during a single large upload. */
export interface PartCheckpointTracker {
  markCompleted(partIndex: number): Promise<void>;
  flush(): Promise<void>;
  finish(retain?: boolean): Promise<void>;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sortedUnique(parts: Iterable<number>): number[] {
  return [...new Set(parts)].sort((a, b) => a - b);
}

/** Deterministic JSON used as the HMAC input: fixed field order, parts sorted/deduped. */
export function canonicalCheckpointPayload(record: Omit<UploadPartCheckpoint, 'mac'> | PartCheckpointDraft & { kid?: string }): string {
  const body: Record<string, unknown> = {
    v: 2,
    kid: (record as { kid?: string }).kid ?? '',
    fileId: record.fileId,
    totalParts: record.totalParts,
    partBytes: record.partBytes,
    completedParts: sortedUnique(record.completedParts),
    contentSha256: record.contentSha256,
  };
  if (record.ownerId !== undefined) body.ownerId = record.ownerId;
  if (record.dcId !== undefined) body.dcId = record.dcId;
  body.updatedAt = record.updatedAt;
  return JSON.stringify(body);
}

export function computeCheckpointMac(key: Buffer | Uint8Array, payload: string): Buffer {
  return crypto.createHmac('sha256', key).update(payload, 'utf8').digest();
}

function macMatches(expected: Buffer, receivedBase64: string): boolean {
  const received = Buffer.from(receivedBase64, 'base64');
  if (received.length !== MAC_BYTES) return false;
  return crypto.timingSafeEqual(expected, received);
}

function parseCompletedParts(raw: unknown, totalParts: number): number[] | null {
  if (!Array.isArray(raw)) return null;
  const result: number[] = [];
  for (const item of raw) {
    if (!Number.isSafeInteger(item)) return null;
    const idx = item as number;
    if (idx < 0 || idx >= totalParts) return null;
    result.push(idx);
  }
  return result;
}

function hasOnlyKnownFields(raw: Record<string, unknown>): boolean {
  return Object.keys(raw).every((key) => ALLOWED_RECORD_FIELDS.has(key));
}

function parsePartCheckpoint(raw: unknown): UploadPartCheckpoint | null {
  if (!isPlainRecord(raw) || raw.v !== 2) return null;
  if (!hasOnlyKnownFields(raw)) return null;
  if (typeof raw.kid !== 'string' || !raw.kid) return null;
  if (typeof raw.mac !== 'string' || !raw.mac) return null;
  if (typeof raw.fileId !== 'string' || !raw.fileId) return null;
  if (!Number.isSafeInteger(raw.totalParts) || (raw.totalParts as number) < 1) return null;
  if (!Number.isSafeInteger(raw.partBytes) || (raw.partBytes as number) < 1) return null;
  if (typeof raw.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.contentSha256)) return null;
  const completedParts = parseCompletedParts(raw.completedParts, raw.totalParts as number);
  if (!completedParts) return null;
  const cp: UploadPartCheckpoint = {
    v: 2,
    kid: raw.kid,
    fileId: raw.fileId,
    totalParts: raw.totalParts as number,
    partBytes: raw.partBytes as number,
    completedParts,
    contentSha256: raw.contentSha256,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    mac: raw.mac,
  };
  if (typeof raw.ownerId === 'string' && raw.ownerId) cp.ownerId = raw.ownerId;
  if (Number.isSafeInteger(raw.dcId) && (raw.dcId as number) >= 0) cp.dcId = raw.dcId as number;
  return cp;
}

/** Computes a streaming SHA-256 from an already-open descriptor. */
export async function computeFileHandleSha256(file: fs.promises.FileHandle, size: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    if (bytesRead === 0) throw new Error(`Leitura curta durante hash SHA-256 no offset ${position}`);
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

/** Computes a streaming SHA-256 of the entire file for collision-safe resume validation. */
export async function computeFileSha256(filePath: string): Promise<string> {
  const file = await fs.promises.open(filePath, 'r');
  try {
    const stat = await file.stat();
    return await computeFileHandleSha256(file, stat.size);
  } finally {
    await file.close();
  }
}

interface RawRecordRead {
  kind: 'missing' | 'invalid' | 'valid';
  checkpoint?: UploadPartCheckpoint;
}

type VerifiedRecord = { ok: true; value: UploadPartCheckpoint } | { ok: false };

/**
 * Atomic JSON store for intra-message upload part progress (`>= 10 MiB`).
 * Records are HMAC-authenticated (kid + mac); a tampered, legacy or diverging
 * record is discarded and reported so the caller starts fresh under a new fileId.
 */
export class UploadPartCheckpointStore {
  readonly checkpointDir: string;
  readonly flushPartInterval: number;
  readonly flushTimeMs: number;
  readonly now: () => number;
  readonly keyProvider: PartCheckpointKeyProvider | undefined;
  private readonly log: (message: string) => void;

  constructor(checkpointDir: string, options: UploadPartCheckpointOptions = {}) {
    this.checkpointDir = checkpointDir;
    this.flushPartInterval = Math.max(1, options.flushPartInterval ?? DEFAULT_FLUSH_PART_INTERVAL);
    this.flushTimeMs = Math.max(1, options.flushTimeMs ?? DEFAULT_FLUSH_TIME_MS);
    this.now = options.now ?? Date.now;
    this.keyProvider = options.keyProvider;
    this.log = options.log ?? (() => {});
  }

  shouldTrack(totalBytes: number): boolean {
    return totalBytes >= LARGE_MESSAGE_THRESHOLD_BYTES;
  }

  filePathFor(fileId: string, ownerId?: string, dcId?: number): string {
    const scopeKey = ownerId !== undefined || dcId !== undefined
      ? `${fileId}|${ownerId ?? ''}|${dcId ?? ''}`
      : fileId;
    return path.join(this.checkpointDir, `${sha256Hex(scopeKey)}.part-cp.json`);
  }

  private async resolveKey(): Promise<{ kid: string; key: Buffer }> {
    if (!this.keyProvider) throw new CheckpointKeyUnavailableError();
    return this.keyProvider.resolveKey();
  }

  private async readRawRecord(recordPath: string): Promise<RawRecordRead> {
    let text: string;
    try {
      text = await fs.promises.readFile(recordPath, 'utf8');
    } catch {
      return { kind: 'missing' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { kind: 'invalid' };
    }
    const checkpoint = parsePartCheckpoint(parsed);
    if (!checkpoint) return { kind: 'invalid' };
    return { kind: 'valid', checkpoint };
  }

  private verify(checkpoint: UploadPartCheckpoint, key: Buffer, kid: string): VerifiedRecord {
    if (checkpoint.kid !== kid) return { ok: false };
    const expected = computeCheckpointMac(key, canonicalCheckpointPayload(checkpoint));
    const matches = macMatches(expected, checkpoint.mac);
    expected.fill(0);
    if (!matches) return { ok: false };
    return { ok: true, value: checkpoint };
  }

  async load(fileId: string, ownerId?: string, dcId?: number): Promise<UploadPartCheckpoint | null> {
    const { kid, key } = await this.resolveKey();
    try {
      const read = await this.readRawRecord(this.filePathFor(fileId, ownerId, dcId));
      if (read.kind !== 'valid' || !read.checkpoint) return null;
      const verified = this.verify(read.checkpoint, key, kid);
      if (!verified.ok) return null;
      return verified.value;
    } finally {
      key.fill(0);
    }
  }

  async save(checkpoint: PartCheckpointDraft): Promise<void> {
    const { kid, key } = await this.resolveKey();
    try {
      await this.saveWithKey(checkpoint, kid, key);
    } finally {
      key.fill(0);
    }
  }

  private async saveWithKey(checkpoint: PartCheckpointDraft, kid: string, key: Buffer): Promise<void> {
    const targetPath = this.filePathFor(checkpoint.fileId, checkpoint.ownerId, checkpoint.dcId);
    await fs.promises.mkdir(this.checkpointDir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const completedParts = sortedUnique(checkpoint.completedParts);
    const payload: Omit<UploadPartCheckpoint, 'mac'> = {
      v: 2,
      kid,
      fileId: checkpoint.fileId,
      totalParts: checkpoint.totalParts,
      partBytes: checkpoint.partBytes,
      completedParts,
      contentSha256: checkpoint.contentSha256,
      updatedAt: checkpoint.updatedAt,
    };
    if (checkpoint.ownerId !== undefined) payload.ownerId = checkpoint.ownerId;
    if (checkpoint.dcId !== undefined) payload.dcId = checkpoint.dcId;
    const mac = computeCheckpointMac(key, canonicalCheckpointPayload(payload)).toString('base64');
    const body = JSON.stringify({ ...payload, mac });
    try {
      await fs.promises.writeFile(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmpPath, targetPath);
    } catch (err) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async remove(fileId: string, ownerId?: string, dcId?: number): Promise<void> {
    await fs.promises.rm(this.filePathFor(fileId, ownerId, dcId), { force: true });
  }

  /** Remove only abandoned atomic-write temp files; persisted checkpoints are never age-pruned. */
  async cleanupStaleTemporaryFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.promises.readdir(this.checkpointDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
      throw error;
    }
    const cutoff = this.now() - Math.max(0, maxAgeMs);
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp') || !entry.name.includes('.part-cp.json.')) continue;
      const target = path.join(this.checkpointDir, entry.name);
      const stat = await fs.promises.stat(target).catch(() => null);
      if (!stat || stat.mtimeMs > cutoff) continue;
      await fs.promises.rm(target, { force: true });
      removed++;
    }
    return removed;
  }

  private matchesTarget(checkpoint: UploadPartCheckpoint, target: PartCheckpointTarget): boolean {
    return checkpoint.fileId === target.fileId &&
      checkpoint.totalParts === target.totalParts &&
      checkpoint.partBytes === target.partBytes &&
      checkpoint.contentSha256 === target.contentSha256 &&
      checkpoint.ownerId === target.ownerId &&
      checkpoint.dcId === target.dcId;
  }

  private async discard(recordPath: string): Promise<PartResumeOutcome> {
    await fs.promises.rm(recordPath, { force: true });
    this.log('[upload] checkpoint invalido descartado');
    return { completedParts: new Set<number>(), rejected: true };
  }

  async prepareResume(target: PartCheckpointTarget): Promise<PartResumeOutcome> {
    const { kid, key } = await this.resolveKey();
    try {
      return await this.prepareResumeWithKey(target, kid, key);
    } finally {
      key.fill(0);
    }
  }

  private async prepareResumeWithKey(target: PartCheckpointTarget, kid: string, key: Buffer): Promise<PartResumeOutcome> {
    const recordPath = this.filePathFor(target.fileId, target.ownerId, target.dcId);
    const read = await this.readRawRecord(recordPath);
    if (read.kind === 'missing') return { completedParts: new Set<number>(), rejected: false };
    if (read.kind !== 'valid' || !read.checkpoint) return this.discard(recordPath);
    const verified = this.verify(read.checkpoint, key, kid);
    if (!verified.ok) return this.discard(recordPath);
    if (!this.matchesTarget(verified.value, target)) return this.discard(recordPath);
    return { completedParts: new Set<number>(verified.value.completedParts), rejected: false };
  }

  createTracker(initial: PartCheckpointTarget & { completedParts?: Iterable<number> }): PartCheckpointTracker {
    const completed = new Set<number>(initial.completedParts ?? []);
    let pendingSinceFlush = 0;
    let lastFlushAt = this.now();
    let persistQueue: Promise<void> = Promise.resolve();

    const flush = async (): Promise<void> => {
      if (pendingSinceFlush === 0) return;
      pendingSinceFlush = 0;
      const snapshot: PartCheckpointDraft = {
        v: 2 as const,
        fileId: initial.fileId,
        totalParts: initial.totalParts,
        partBytes: initial.partBytes,
        completedParts: [...completed],
        contentSha256: initial.contentSha256,
        updatedAt: this.now(),
      };
      if (initial.ownerId !== undefined) snapshot.ownerId = initial.ownerId;
      if (initial.dcId !== undefined) snapshot.dcId = initial.dcId;
      lastFlushAt = this.now();
      const persist = persistQueue.catch(() => {}).then(() => this.save(snapshot));
      persistQueue = persist;
      try {
        await persist;
      } catch (err) {
        // Keep a pending marker so the final flush can retry a failed checkpoint write.
        pendingSinceFlush++;
        throw err;
      }
    };

    const markCompleted = async (partIndex: number): Promise<void> => {
      completed.add(partIndex);
      pendingSinceFlush++;
      const elapsed = this.now() - lastFlushAt;
      if (pendingSinceFlush >= this.flushPartInterval || elapsed >= this.flushTimeMs) {
        await flush();
      }
    };

    const finish = async (retain = false): Promise<void> => {
      if (retain) {
        await flush();
        return;
      }
      pendingSinceFlush = 0;
      await this.remove(initial.fileId, initial.ownerId, initial.dcId);
    };

    return { markCompleted, flush, finish };
  }
}
