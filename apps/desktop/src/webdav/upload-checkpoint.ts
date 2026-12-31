// Persistent upload checkpoint store: atomic JSON per path with encrypted fileKey envelope.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import type { EncryptedEnvelope } from '../crypto';
import type { ChatRef, IndexPart } from '../index-store';
import { acquireUploadOperationLock } from './upload-operation-lock';

/** Metadata for a single uploaded part stored inside a checkpoint. */
export interface CheckpointPart {
  partIndex: number;
  msgId: number;
  plainSize: number;
  encSize: number;
  chat?: ChatRef | null;
}

/** Serializable upload checkpoint persisted on disk between retries. */
export interface PendingPublicationOwner {
  partIndex: number;
  ownerId: string;
}

export type PublicationJournalStatus = 'prepared' | 'sending' | 'unknown' | 'confirmed' | 'committed';

export interface PublicationJournalState {
  status: PublicationJournalStatus;
  partIndex: number;
  randomId: string;
  ownerId: string;
  msgId?: number;
}

export interface UploadCheckpoint {
  v: number;
  /** 0 = legacy sendFile without durable randomId; 1 = explicit SendMedia identity. */
  publicationVersion?: number;
  reqPath: string;
  totalPlain: number;
  partSizeMib: number;
  contentSha256: string;
  fileId: string;
  wrappedKey: EncryptedEnvelope;
  ref: ChatRef | null;
  parts: CheckpointPart[];
  pendingPublication?: PendingPublicationOwner;
  publicationState?: PublicationJournalState;
}

/** Local upload characteristics checked before resuming an existing checkpoint. */
export interface CheckpointMatchTarget {
  reqPath: string;
  totalPlain: number;
  partSizeMib: number;
  contentSha256: string;
  ref?: ChatRef | null;
  partsMeta: readonly { plainSize: number; encSize: number }[];
  masterKey: Buffer;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidWrappedKey(value: unknown): value is EncryptedEnvelope {
  if (!isPlainRecord(value)) return false;
  return typeof value.iv === 'string' && typeof value.tag === 'string' && typeof value.ct === 'string';
}

function parseChatRef(value: unknown): ChatRef | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.type !== 'string') return null;
  return value as ChatRef;
}

function parsePart(raw: unknown): CheckpointPart | null {
  if (!isPlainRecord(raw)) return null;
  if (!Number.isSafeInteger(raw.partIndex) || (raw.partIndex as number) < 0) return null;
  if (!Number.isSafeInteger(raw.msgId) || (raw.msgId as number) <= 0) return null;
  if (!Number.isSafeInteger(raw.plainSize) || (raw.plainSize as number) < 0) return null;
  if (!Number.isSafeInteger(raw.encSize) || (raw.encSize as number) < 0) return null;
  const chat = parseChatRef(raw.chat);
  const part: CheckpointPart = {
    partIndex: raw.partIndex as number,
    msgId: raw.msgId as number,
    plainSize: raw.plainSize as number,
    encSize: raw.encSize as number,
  };
  if (chat) part.chat = chat;
  return part;
}

function parsePartsList(rawParts: unknown): CheckpointPart[] | null {
  if (!Array.isArray(rawParts)) return null;
  const parsed: CheckpointPart[] = [];
  for (const item of rawParts) {
    const part = parsePart(item);
    if (!part) return null;
    parsed.push(part);
  }
  return parsed;
}

function parsePublicationState(raw: unknown): PublicationJournalState | null {
  if (!isPlainRecord(raw)) return null;
  const statuses: PublicationJournalStatus[] = ['prepared', 'sending', 'unknown', 'confirmed', 'committed'];
  if (!statuses.includes(raw.status as PublicationJournalStatus)) return null;
  if (!Number.isSafeInteger(raw.partIndex) || (raw.partIndex as number) < 0) return null;
  if (typeof raw.randomId !== 'string' || !/^[1-9][0-9]*$/.test(raw.randomId) || BigInt(raw.randomId) >= (1n << 63n)) return null;
  if (typeof raw.ownerId !== 'string' || !raw.ownerId.trim() || raw.ownerId.length > 128) return null;
  if (raw.msgId !== undefined && (!Number.isSafeInteger(raw.msgId) || (raw.msgId as number) <= 0)) return null;
  if (raw.status === 'confirmed' && raw.msgId === undefined) return null;
  return {
    status: raw.status as PublicationJournalStatus,
    partIndex: raw.partIndex as number,
    randomId: raw.randomId,
    ownerId: raw.ownerId,
    ...(raw.msgId !== undefined ? { msgId: raw.msgId as number } : {}),
  };
}

function parsePendingPublication(raw: unknown): PendingPublicationOwner | null {
  if (!isPlainRecord(raw)) return null;
  if (!Number.isSafeInteger(raw.partIndex) || (raw.partIndex as number) < 0) return null;
  if (typeof raw.ownerId !== 'string' || !raw.ownerId.trim() || raw.ownerId.length > 128) return null;
  return { partIndex: raw.partIndex as number, ownerId: raw.ownerId };
}

function parseCheckpoint(raw: unknown): UploadCheckpoint | null {
  if (!isPlainRecord(raw) || raw.v !== 1) return null;
  if (typeof raw.reqPath !== 'string' || typeof raw.fileId !== 'string') return null;
  if (typeof raw.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.contentSha256)) return null;
  if (!Number.isSafeInteger(raw.totalPlain) || (raw.totalPlain as number) < 0) return null;
  if (!Number.isSafeInteger(raw.partSizeMib) || (raw.partSizeMib as number) < 1) return null;
  if (!isValidWrappedKey(raw.wrappedKey)) return null;
  const parts = parsePartsList(raw.parts);
  if (!parts) return null;
  const publicationVersion = raw.publicationVersion === undefined ? 0 : raw.publicationVersion;
  if (publicationVersion !== 0 && publicationVersion !== 1) return null;
  const pendingPublication = raw.pendingPublication === undefined ? undefined : parsePendingPublication(raw.pendingPublication);
  if (raw.pendingPublication !== undefined && (!pendingPublication || pendingPublication.partIndex !== parts.length)) return null;
  const publicationState = raw.publicationState === undefined ? undefined : parsePublicationState(raw.publicationState);
  if (raw.publicationState !== undefined && !publicationState) return null;
  if (publicationState && publicationState.status !== 'committed' && publicationState.partIndex !== parts.length) return null;
  if (publicationState && publicationState.status !== 'committed') {
    if (!pendingPublication || pendingPublication.partIndex !== publicationState.partIndex || pendingPublication.ownerId !== publicationState.ownerId) return null;
  }
  if (publicationState?.status === 'committed' && (publicationState.partIndex !== parts.length - 1 || pendingPublication)) return null;
  return {
    v: 1,
    publicationVersion: publicationVersion as number,
    reqPath: raw.reqPath,
    totalPlain: raw.totalPlain as number,
    partSizeMib: raw.partSizeMib as number,
    contentSha256: raw.contentSha256,
    fileId: raw.fileId,
    wrappedKey: {
      v: typeof raw.wrappedKey.v === 'number' ? raw.wrappedKey.v : 1,
      iv: raw.wrappedKey.iv,
      tag: raw.wrappedKey.tag,
      ct: raw.wrappedKey.ct,
    },
    ref: parseChatRef(raw.ref),
    parts,
    ...(pendingPublication ? { pendingPublication } : {}),
    ...(publicationState ? { publicationState } : {}),
  };
}

function serializePart(part: CheckpointPart): CheckpointPart {
  const clean: CheckpointPart = {
    partIndex: part.partIndex,
    msgId: part.msgId,
    plainSize: part.plainSize,
    encSize: part.encSize,
  };
  if (part.chat) clean.chat = part.chat;
  return clean;
}

// Explicit field projection ensures no transient secret (such as fileKey) can ever be serialized.
function serializeCheckpoint(cp: UploadCheckpoint): UploadCheckpoint {
  return {
    v: 1,
    publicationVersion: cp.publicationVersion ?? 0,
    reqPath: cp.reqPath,
    totalPlain: cp.totalPlain,
    partSizeMib: cp.partSizeMib,
    contentSha256: cp.contentSha256,
    fileId: cp.fileId,
    wrappedKey: {
      v: cp.wrappedKey.v ?? 1,
      iv: cp.wrappedKey.iv,
      tag: cp.wrappedKey.tag,
      ct: cp.wrappedKey.ct,
    },
    ref: cp.ref ?? null,
    parts: cp.parts.map(serializePart),
    ...(cp.pendingPublication ? { pendingPublication: { ...cp.pendingPublication } } : {}),
    ...(cp.publicationState ? { publicationState: { ...cp.publicationState } } : {}),
  };
}

function sameChatRef(a: ChatRef | null, b: ChatRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.type === b.type
    && String(a.id ?? '') === String(b.id ?? '')
    && String(a.hash ?? '') === String(b.hash ?? '');
}

function partsMatchMeta(
  parts: readonly CheckpointPart[],
  partsMeta: readonly { plainSize: number; encSize: number }[],
): boolean {
  if (parts.length > partsMeta.length) return false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const meta = partsMeta[i];
    if (part.partIndex !== i) return false;
    if (part.plainSize !== meta.plainSize || part.encSize !== meta.encSize) return false;
  }
  return true;
}

/** Converts checkpoint part entries into IndexPart records for index commits or orphan cleanup. */
export function checkpointPartsToIndexParts(checkpoint: UploadCheckpoint): IndexPart[] {
  return checkpoint.parts.map((part) => {
    const chat = part.chat ?? checkpoint.ref ?? null;
    if (chat) {
      return { msgId: part.msgId, size: part.plainSize, encSize: part.encSize, chat, dono: true };
    }
    return { msgId: part.msgId, size: part.plainSize, encSize: part.encSize };
  });
}

/** Atomic JSON persistence for resumable chunked WebDAV uploads. */
export class UploadCheckpointStore {
  readonly checkpointDir: string;
  private readonly _log: (line: string) => void;

  constructor(checkpointDir: string, log: (line: string) => void = () => {}) {
    this.checkpointDir = checkpointDir;
    this._log = log;
  }

  filePathFor(reqPath: string): string {
    return path.join(this.checkpointDir, `${sha256Hex(reqPath)}.json`);
  }

  acquireOperationLock(reqPath: string): Promise<() => Promise<void>> {
    return acquireUploadOperationLock(this.filePathFor(reqPath) + '.lock', reqPath);
  }

  async load(reqPath: string): Promise<UploadCheckpoint | null> {
    const targetPath = this.filePathFor(reqPath);
    let raw: string;
    try {
      raw = await fs.promises.readFile(targetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (cause) {
      await this._quarantineCorrupt(targetPath, 'corrompido (JSON inválido)', cause);
      return null;
    }

    const checkpoint = parseCheckpoint(parsed);
    if (!checkpoint) {
      await this._quarantineCorrupt(targetPath, 'inválido (schema incompatível)');
      return null;
    }
    return checkpoint;
  }

  private async _quarantineCorrupt(targetPath: string, reason: string, cause?: unknown): Promise<void> {
    const quarantinePath = `${targetPath}.corrupt-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    try {
      await fs.promises.rename(targetPath, quarantinePath);
      this._log(`[WARN] Checkpoint de upload ${reason}; movido para quarentena: ${quarantinePath}`);
      return;
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    }
    try {
      await fs.promises.rm(targetPath, { force: true });
      this._log(`[WARN] Checkpoint de upload ${reason}; removido após falha de rename: ${targetPath}`);
    } catch {
      const error = Object.assign(new Error(`Checkpoint de upload ${reason} e não pôde ser isolado: ${targetPath}`), {
        code: 'ECHECKPOINTCORRUPT',
        ...(cause !== undefined ? { cause } : {}),
      });
      throw error;
    }
  }

  async save(checkpoint: UploadCheckpoint): Promise<void> {
    const targetPath = this.filePathFor(checkpoint.reqPath);
    await fs.promises.mkdir(this.checkpointDir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify(serializeCheckpoint(checkpoint));
    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmpPath, targetPath);
    } catch (err) {
      await this._removeTmpAfterFailure(tmpPath, targetPath, err);
      throw err;
    }
  }

  private async _removeTmpAfterFailure(tmpPath: string, targetPath: string, originalError: unknown): Promise<void> {
    const tmpRemoved = await fs.promises.rm(tmpPath, { force: true }).then(() => true, () => false);
    if (!tmpRemoved) {
      const originalMessage = (originalError as { message?: unknown }).message;
      throw Object.assign(
        new Error(`Não consegui gravar ${targetPath} nem remover o temporário ${tmpPath}: ${String(originalMessage ?? originalError)}`),
        { code: (originalError as { code?: unknown }).code },
      );
    }
  }

  async remove(reqPath: string): Promise<void> {
    await fs.promises.rm(this.filePathFor(reqPath), { force: true });
  }

  /** Enumerates valid persisted checkpoints without modifying malformed or unknown files. */
  async listAll(): Promise<UploadCheckpoint[]> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.promises.readdir(this.checkpointDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    const checkpoints: UploadCheckpoint[] = [];
    for (const entry of entries) {
      const checkpoint = await this._readListedCheckpoint(entry);
      if (checkpoint) checkpoints.push(checkpoint);
    }
    return checkpoints;
  }

  private async _readListedCheckpoint(entry: import('node:fs').Dirent): Promise<UploadCheckpoint | null> {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) return null;
    try {
      const filePath = path.join(this.checkpointDir, entry.name);
      const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as unknown;
      const checkpoint = parseCheckpoint(raw);
      if (!checkpoint || this.filePathFor(checkpoint.reqPath) !== filePath) return null;
      return checkpoint;
    } catch {
      // Invalid checkpoints are intentionally left untouched for diagnosis.
      return null;
    }
  }

  validateMatch(checkpoint: UploadCheckpoint, target: CheckpointMatchTarget): Buffer | null {
    if (checkpoint.reqPath !== target.reqPath) return null;
    if (checkpoint.totalPlain !== target.totalPlain) return null;
    if (checkpoint.partSizeMib !== target.partSizeMib) return null;
    if (checkpoint.contentSha256 !== target.contentSha256) return null;
    if (target.ref !== undefined && !sameChatRef(checkpoint.ref, target.ref ?? null)) return null;
    if (!partsMatchMeta(checkpoint.parts, target.partsMeta)) return null;
    try {
      return cryptoMod.unwrapFileKey(target.masterKey, checkpoint.wrappedKey, checkpoint.fileId);
    } catch {
      return null;
    }
  }
}
