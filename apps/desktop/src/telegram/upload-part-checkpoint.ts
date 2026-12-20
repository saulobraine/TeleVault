'use strict';
// Intra-message upload part checkpoint store for large Telegram uploads (>= 10 MiB).
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');

export const LARGE_MESSAGE_THRESHOLD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_FLUSH_PART_INTERVAL = 1;
export const DEFAULT_FLUSH_TIME_MS = 1000;

/** Persisted intra-message checkpoint payload. */
export interface UploadPartCheckpoint {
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

/** Options for {@link UploadPartCheckpointStore}. */
export interface UploadPartCheckpointOptions {
  flushPartInterval?: number;
  flushTimeMs?: number;
  now?: () => number;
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

function parsePartCheckpoint(raw: unknown): UploadPartCheckpoint | null {
  if (!isPlainRecord(raw) || raw.v !== 2) return null;
  if (typeof raw.fileId !== 'string' || !raw.fileId) return null;
  if (!Number.isSafeInteger(raw.totalParts) || (raw.totalParts as number) < 1) return null;
  if (!Number.isSafeInteger(raw.partBytes) || (raw.partBytes as number) < 1) return null;
  if (typeof raw.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.contentSha256)) return null;
  const completedParts = parseCompletedParts(raw.completedParts, raw.totalParts as number);
  if (!completedParts) return null;
  const cp: UploadPartCheckpoint = {
    v: 2,
    fileId: raw.fileId,
    totalParts: raw.totalParts as number,
    partBytes: raw.partBytes as number,
    completedParts,
    contentSha256: raw.contentSha256,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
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

/**
 * Atomic JSON store for intra-message upload part progress (`>= 10 MiB`),
 * flushing each confirmed part (or after `flushTimeMs`) and invalidating on `contentSha256` drift.
 */
export class UploadPartCheckpointStore {
  readonly checkpointDir: string;
  readonly flushPartInterval: number;
  readonly flushTimeMs: number;
  readonly now: () => number;

  constructor(checkpointDir: string, options: UploadPartCheckpointOptions = {}) {
    this.checkpointDir = checkpointDir;
    this.flushPartInterval = Math.max(1, options.flushPartInterval ?? DEFAULT_FLUSH_PART_INTERVAL);
    this.flushTimeMs = Math.max(1, options.flushTimeMs ?? DEFAULT_FLUSH_TIME_MS);
    this.now = options.now ?? Date.now;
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

  async load(fileId: string, ownerId?: string, dcId?: number): Promise<UploadPartCheckpoint | null> {
    try {
      const raw = await fs.promises.readFile(this.filePathFor(fileId, ownerId, dcId), 'utf8');
      return parsePartCheckpoint(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }

  async save(checkpoint: UploadPartCheckpoint): Promise<void> {
    const targetPath = this.filePathFor(checkpoint.fileId, checkpoint.ownerId, checkpoint.dcId);
    await fs.promises.mkdir(this.checkpointDir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const body: Record<string, unknown> = {
      v: 2,
      fileId: checkpoint.fileId,
      totalParts: checkpoint.totalParts,
      partBytes: checkpoint.partBytes,
      completedParts: [...new Set(checkpoint.completedParts)].sort((a, b) => a - b),
      contentSha256: checkpoint.contentSha256,
      updatedAt: checkpoint.updatedAt,
    };
    if (checkpoint.ownerId !== undefined) body.ownerId = checkpoint.ownerId;
    if (checkpoint.dcId !== undefined) body.dcId = checkpoint.dcId;
    const payload = JSON.stringify(body);
    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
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
    try { entries = await fs.promises.readdir(this.checkpointDir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0; throw error; }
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

  async prepareResume(target: PartCheckpointTarget): Promise<Set<number>> {
    const existing = await this.load(target.fileId, target.ownerId, target.dcId);
    if (!existing) return new Set<number>();
    const matches =
      existing.fileId === target.fileId &&
      existing.totalParts === target.totalParts &&
      existing.partBytes === target.partBytes &&
      existing.contentSha256 === target.contentSha256 &&
      existing.ownerId === target.ownerId &&
      existing.dcId === target.dcId;
    if (matches) return new Set<number>(existing.completedParts);
    await this.remove(target.fileId, target.ownerId, target.dcId);
    return new Set<number>();
  }

  createTracker(initial: PartCheckpointTarget & { completedParts?: Iterable<number> }): PartCheckpointTracker {
    const completed = new Set<number>(initial.completedParts ?? []);
    let pendingSinceFlush = 0;
    let lastFlushAt = this.now();
    let persistQueue: Promise<void> = Promise.resolve();

    const flush = async (): Promise<void> => {
      if (pendingSinceFlush === 0) return;
      pendingSinceFlush = 0;
      const snapshot: UploadPartCheckpoint = {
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
      await flush();
      if (!retain) await this.remove(initial.fileId, initial.ownerId, initial.dcId);
    };

    return { markCompleted, flush, finish };
  }
}
