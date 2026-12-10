'use strict';
// Delta checkpoint persistence extracted from televault-cli.ts (835-1016).
// Behavior-preserving move: one base envelope per key + append-only JSONL
// deltas with geometric compaction; legacy full records load as fallback.
// Boundary: UploadSession and CliRuntimeDeps are replaced by structural
// minimal types (DeltaCheckpointSession / DeltaCheckpointDeps) — no import
// cycle with televault-cli.ts; EncryptedEnvelope/upload-core/upload-checkpoint
// types come straight from src/.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');
import type { EncryptedEnvelope } from '../src/crypto';
import type { CheckpointDeltaStorePort, CompletedPart, UploadCheckpointDelta, UploadCheckpointRecord } from '../src/cli/upload-core';
import type { UploadCheckpoint } from '../src/webdav/upload-checkpoint';

/** Bytes per MiB: single definition shared by delta checkpoint sizing and the CLI session identity check. */
export const UPLOAD_MIB_BYTES = 1024 * 1024;

/** Minimal structural slice of the CLI upload session the delta port reads. */
export interface DeltaCheckpointSession {
  readonly fileId: string;
  readonly wrappedKey: EncryptedEnvelope | null;
}

/** Minimal structural slice of CliRuntimeDeps the delta port reads. */
export interface DeltaCheckpointDeps {
  readonly checkpointDir?: string;
  readonly checkpointStore: {
    readonly checkpointDir: string;
    load(key: string): Promise<UploadCheckpoint | null>;
  };
}

export interface DeltaCheckpointBase {
  v: 1;
  checkpointKey: string;
  totalPlainSize: number;
  partSizeBytes: number;
  contentDigest: string;
  fileId: string;
  wrappedKey: EncryptedEnvelope | null;
  parts: CompletedPart[];
}

export function resolveCheckpointDir(deps: DeltaCheckpointDeps): string {
  return deps.checkpointDir || deps.checkpointStore.checkpointDir;
}

function deltaCheckpointPaths(checkpointDir: string, key: string): { basePath: string; deltasPath: string } {
  const stem = crypto.createHash('sha256').update(key).digest('hex');
  return {
    basePath: path.join(checkpointDir, `${stem}.base.json`),
    deltasPath: path.join(checkpointDir, `${stem}.deltas.jsonl`),
  };
}

function isValidCompletedPart(value: unknown): value is CompletedPart {
  if (!value || typeof value !== 'object') return false;
  const part = value as CompletedPart;
  return Number.isSafeInteger(part.partIndex) && part.partIndex >= 0
    && Number.isSafeInteger(part.msgId) && part.msgId > 0
    && Number.isSafeInteger(part.plainSize) && part.plainSize >= 0
    && Number.isSafeInteger(part.encSize) && part.encSize >= 0;
}

/** Reads the delta base envelope (identity + session) for one key; null when absent or untrusted. */
export function readDeltaCheckpointBase(checkpointDir: string, key: string): DeltaCheckpointBase | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(deltaCheckpointPaths(checkpointDir, key).basePath, 'utf8')) as DeltaCheckpointBase;
    if (parsed.v !== 1 || parsed.checkpointKey !== key) return null;
    if (!Number.isSafeInteger(parsed.totalPlainSize) || !Number.isSafeInteger(parsed.partSizeBytes)) return null;
    if (typeof parsed.contentDigest !== 'string' || !parsed.contentDigest || typeof parsed.fileId !== 'string') return null;
    if (!Array.isArray(parsed.parts) || !parsed.parts.every(isValidCompletedPart)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function dedupePartsByIndex(parts: CompletedPart[]): CompletedPart[] {
  const byIndex = new Map<number, CompletedPart>();
  for (const part of parts) byIndex.set(part.partIndex, part);
  return [...byIndex.values()].sort((a, b) => a.partIndex - b.partIndex);
}

function parseDeltaLines(content: string): CompletedPart[] {
  const parts: CompletedPart[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as UploadCheckpointDelta;
      if (parsed.version !== 1 || !Array.isArray(parsed.newParts)) continue;
      for (const part of parsed.newParts) {
        if (isValidCompletedPart(part)) parts.push(part);
      }
    } catch {
      // Torn final append after a crash: that part simply resumes as missing.
    }
  }
  return parts;
}

async function writeDeltaBaseAtomically(basePath: string, base: DeltaCheckpointBase): Promise<void> {
  const tmpPath = `${basePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(base));
  await fs.promises.rename(tmpPath, basePath);
}

/**
 * Disk delta checkpoint adapter: one base file per key (identity + session
 * envelope + compacted parts) plus an append-only JSONL of deltas in the same
 * checkpoint directory. Load reconstructs with dedupe by partIndex (sparse
 * sets survive, resolving the old sequential-prefix assumption); clear removes
 * both files. When delta bytes reach base bytes the deltas fold into a fresh
 * base (geometric compaction), so bytes written stay ~O(parts). Legacy
 * full-record checkpoints still load as a migration fallback and seed the
 * first delta base.
 */
export function createDeltaCheckpointPort(
  deps: DeltaCheckpointDeps,
  session: DeltaCheckpointSession,
): CheckpointDeltaStorePort {
  const checkpointDir = resolveCheckpointDir(deps);
  const loadedRecordByKey = new Map<string, UploadCheckpointRecord>();

  const legacyRecord = async (key: string): Promise<UploadCheckpointRecord | null> => {
    const checkpoint = await deps.checkpointStore.load(key);
    if (!checkpoint) return null;
    return {
      version: 1,
      checkpointKey: checkpoint.reqPath,
      totalPlainSize: checkpoint.totalPlain,
      partSizeBytes: checkpoint.partSizeMib * UPLOAD_MIB_BYTES,
      contentDigest: checkpoint.contentSha256,
      completedParts: checkpoint.parts.map((part) => ({ partIndex: part.partIndex, msgId: part.msgId, plainSize: part.plainSize, encSize: part.encSize })),
    };
  };

  const reconstruct = async (key: string): Promise<UploadCheckpointRecord | null> => {
    const base = readDeltaCheckpointBase(checkpointDir, key);
    const { deltasPath } = deltaCheckpointPaths(checkpointDir, key);
    let deltaParts: CompletedPart[] = [];
    try {
      deltaParts = parseDeltaLines(await fs.promises.readFile(deltasPath, 'utf8'));
    } catch {
      deltaParts = [];
    }
    if (!base && deltaParts.length === 0) return legacyRecord(key);
    if (!base) return null;
    return {
      version: 1,
      checkpointKey: key,
      totalPlainSize: base.totalPlainSize,
      partSizeBytes: base.partSizeBytes,
      contentDigest: base.contentDigest,
      completedParts: dedupePartsByIndex([...base.parts, ...deltaParts]),
    };
  };

  return {
    async loadCheckpoint(key: string): Promise<UploadCheckpointRecord | null> {
      const record = await reconstruct(key);
      if (record) loadedRecordByKey.set(key, record);
      return record;
    },
    async appendCheckpointDelta(key: string, delta: UploadCheckpointDelta): Promise<void> {
      if (!session.wrappedKey) return;
      await fs.promises.mkdir(checkpointDir, { recursive: true });
      const { basePath, deltasPath } = deltaCheckpointPaths(checkpointDir, key);
      let base = readDeltaCheckpointBase(checkpointDir, key);
      const identityChanged = base
        && (base.contentDigest !== delta.contentDigest || base.totalPlainSize !== delta.totalPlainSize || base.partSizeBytes !== delta.partSizeBytes);
      if (!base || identityChanged) {
        const seeded = identityChanged ? undefined : loadedRecordByKey.get(key);
        base = {
          v: 1,
          checkpointKey: key,
          totalPlainSize: delta.totalPlainSize,
          partSizeBytes: delta.partSizeBytes,
          contentDigest: delta.contentDigest,
          fileId: session.fileId,
          wrappedKey: session.wrappedKey,
          parts: seeded ? seeded.completedParts : [],
        };
        await writeDeltaBaseAtomically(basePath, base);
        if (identityChanged) await fs.promises.writeFile(deltasPath, '');
      }
      await fs.promises.appendFile(deltasPath, `${JSON.stringify(delta)}\n`);
      loadedRecordByKey.delete(key);
      const [baseStat, deltasStat] = await Promise.all([fs.promises.stat(basePath), fs.promises.stat(deltasPath)]);
      if (deltasStat.size > 0 && deltasStat.size >= baseStat.size) {
        const record = await reconstruct(key);
        if (record) {
          await writeDeltaBaseAtomically(basePath, {
            v: 1,
            checkpointKey: key,
            totalPlainSize: record.totalPlainSize,
            partSizeBytes: record.partSizeBytes,
            contentDigest: record.contentDigest,
            fileId: base.fileId,
            wrappedKey: base.wrappedKey,
            parts: record.completedParts,
          });
          await fs.promises.writeFile(deltasPath, '');
        }
      }
    },
    async clearCheckpoint(key: string): Promise<void> {
      const { basePath, deltasPath } = deltaCheckpointPaths(checkpointDir, key);
      await fs.promises.rm(basePath, { force: true });
      await fs.promises.rm(deltasPath, { force: true });
      loadedRecordByKey.delete(key);
    },
  };
}
