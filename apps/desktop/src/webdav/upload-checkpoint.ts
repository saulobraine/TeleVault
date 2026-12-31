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
  reservationId?: string;
}

export type PublicationJournalStatus = 'prepared' | 'sending' | 'unknown' | 'rejected' | 'confirmed' | 'committed';

export interface PublicationJournalState {
  status: PublicationJournalStatus;
  partIndex: number;
  randomId?: string;
  ownerId: string;
  msgId?: number;
  reservationId?: string;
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
  publications?: PublicationJournalState[];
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


const journalMutationTails = new Map<string, Promise<void>>();

async function withJournalMutationLock<T>(key: string, reqPath: string, action: () => Promise<T>): Promise<T> {
  const previous = journalMutationTails.get(key) ?? Promise.resolve();
  let unlock = (): void => {};
  const current = new Promise<void>((resolve) => { unlock = resolve; });
  const tail = previous.then(() => current);
  journalMutationTails.set(key, tail);
  await previous;
  let releaseFileLock: (() => Promise<void>) | null = null;
  try {
    const lockPath = key + '.journal.lock';
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        releaseFileLock = await acquireUploadOperationLock(lockPath, reqPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EUPLOADINPROGRESS' || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    return await action();
  } finally {
    try {
      if (releaseFileLock) await releaseFileLock();
    } finally {
      unlock();
      if (journalMutationTails.get(key) === tail) journalMutationTails.delete(key);
    }
  }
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
  const statuses: PublicationJournalStatus[] = ['prepared', 'sending', 'unknown', 'rejected', 'confirmed', 'committed'];
  if (!statuses.includes(raw.status as PublicationJournalStatus)) return null;
  if (!Number.isSafeInteger(raw.partIndex) || (raw.partIndex as number) < 0) return null;
  if (raw.randomId !== undefined && (typeof raw.randomId !== 'string' || !/^[1-9][0-9]*$/.test(raw.randomId) || BigInt(raw.randomId) >= (1n << 63n))) return null;
  if (raw.randomId === undefined && raw.status !== 'unknown' && raw.status !== 'committed') return null;
  if (typeof raw.ownerId !== 'string' || !raw.ownerId.trim() || raw.ownerId.length > 128) return null;
  if (raw.msgId !== undefined && (!Number.isSafeInteger(raw.msgId) || (raw.msgId as number) <= 0)) return null;
  if (raw.status === 'confirmed' && raw.msgId === undefined) return null;
  return {
    status: raw.status as PublicationJournalStatus,
    partIndex: raw.partIndex as number,
    ...(typeof raw.randomId === 'string' ? { randomId: raw.randomId } : {}),
    ownerId: raw.ownerId,
    ...(typeof raw.reservationId === 'string' ? { reservationId: raw.reservationId } : {}),
    ...(raw.msgId !== undefined ? { msgId: raw.msgId as number } : {}),
  };
}

function parsePendingPublication(raw: unknown): PendingPublicationOwner | null {
  if (!isPlainRecord(raw)) return null;
  if (!Number.isSafeInteger(raw.partIndex) || (raw.partIndex as number) < 0) return null;
  if (typeof raw.ownerId !== 'string' || !raw.ownerId.trim() || raw.ownerId.length > 128) return null;
  if (raw.reservationId !== undefined && (typeof raw.reservationId !== 'string' || !raw.reservationId.trim() || raw.reservationId.length > 128)) return null;
  return {
    partIndex: raw.partIndex as number,
    ownerId: raw.ownerId,
    ...(typeof raw.reservationId === 'string' ? { reservationId: raw.reservationId } : {}),
  };
}

function parseCheckpoint(raw: unknown): UploadCheckpoint | null {
  if (!isPlainRecord(raw) || (raw.v !== 1 && raw.v !== 2)) return null;
  if (typeof raw.reqPath !== 'string' || typeof raw.fileId !== 'string') return null;
  if (typeof raw.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.contentSha256)) return null;
  if (!Number.isSafeInteger(raw.totalPlain) || (raw.totalPlain as number) < 0) return null;
  if (!Number.isSafeInteger(raw.partSizeMib) || (raw.partSizeMib as number) < 1) return null;
  if (!isValidWrappedKey(raw.wrappedKey)) return null;
  const parts = parsePartsList(raw.parts);
  if (!parts) return null;
  const seenParts = new Set<number>();
  for (const part of parts) {
    if (seenParts.has(part.partIndex)) return null;
    seenParts.add(part.partIndex);
  }
  const publicationVersion = raw.publicationVersion === undefined ? 0 : raw.publicationVersion;
  if (publicationVersion !== 0 && publicationVersion !== 1) return null;
  const pendingPublication = raw.pendingPublication === undefined ? undefined : parsePendingPublication(raw.pendingPublication);
  if (raw.pendingPublication !== undefined && !pendingPublication) return null;
  const publicationState = raw.publicationState === undefined ? undefined : parsePublicationState(raw.publicationState);
  if (raw.publicationState !== undefined && !publicationState) return null;
  let publications: PublicationJournalState[] = [];
  if (raw.v === 2) {
    if (!Array.isArray(raw.publications)) return null;
    for (const item of raw.publications) {
      const publication = parsePublicationState(item);
      if (!publication || publications.some((current) => current.partIndex === publication.partIndex)) return null;
      publications.push(publication);
    }
  } else {
    if (pendingPublication && pendingPublication.partIndex !== parts.length) return null;
    if (publicationState && publicationState.status !== 'committed' && publicationState.partIndex !== parts.length) return null;
    if (publicationState && publicationState.status !== 'committed') {
      if (!pendingPublication || pendingPublication.partIndex !== publicationState.partIndex || pendingPublication.ownerId !== publicationState.ownerId || pendingPublication.reservationId !== publicationState.reservationId) return null;
    }
    if (publicationState?.status === 'committed' && (publicationState.partIndex !== parts.length - 1 || pendingPublication)) return null;
    if (publicationState) publications.push(publicationState);
    else if (pendingPublication) publications.push({ status: 'unknown', partIndex: pendingPublication.partIndex, ownerId: pendingPublication.ownerId, ...(pendingPublication.reservationId ? { reservationId: pendingPublication.reservationId } : {}) });
    for (const part of parts) publications.push({ status: 'committed', partIndex: part.partIndex, ownerId: 'legacy', msgId: part.msgId });
  }
  publications.sort((a, b) => a.partIndex - b.partIndex);
  if (raw.v === 2) {
    for (const part of parts) {
      const publication = publications.find((item) => item.partIndex === part.partIndex);
      if (!publication || publication.status !== 'committed' || publication.msgId !== part.msgId) return null;
    }
    for (const publication of publications) {
      if (publication.status === 'committed' && !parts.some((part) => part.partIndex === publication.partIndex && part.msgId === publication.msgId)) return null;
    }
  }
  return {
    v: 2,
    publicationVersion: publicationVersion as number,
    reqPath: raw.reqPath,
    totalPlain: raw.totalPlain as number,
    partSizeMib: raw.partSizeMib as number,
    contentSha256: raw.contentSha256,
    fileId: raw.fileId,
    wrappedKey: { v: typeof raw.wrappedKey.v === 'number' ? raw.wrappedKey.v : 1, iv: raw.wrappedKey.iv, tag: raw.wrappedKey.tag, ct: raw.wrappedKey.ct },
    ref: parseChatRef(raw.ref),
    parts: parts.sort((a, b) => a.partIndex - b.partIndex),
    publications,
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
  const publications = [...(cp.publications ?? [])];
  if (cp.publicationState && !publications.some((item) => item.partIndex === cp.publicationState?.partIndex)) {
    publications.push({ ...cp.publicationState });
  } else if (cp.pendingPublication && !publications.some((item) => item.partIndex === cp.pendingPublication?.partIndex)) {
    publications.push({ status: 'unknown', ...cp.pendingPublication });
  }
  for (const part of cp.parts) {
    if (!publications.some((item) => item.partIndex === part.partIndex)) {
      publications.push({ status: 'committed', partIndex: part.partIndex, ownerId: 'legacy', msgId: part.msgId });
    }
  }
  publications.sort((a, b) => a.partIndex - b.partIndex);
  return {
    v: 2,
    publicationVersion: cp.publicationVersion ?? 0,
    reqPath: cp.reqPath,
    totalPlain: cp.totalPlain,
    partSizeMib: cp.partSizeMib,
    contentSha256: cp.contentSha256,
    fileId: cp.fileId,
    wrappedKey: { v: cp.wrappedKey.v ?? 1, iv: cp.wrappedKey.iv, tag: cp.wrappedKey.tag, ct: cp.wrappedKey.ct },
    ref: cp.ref ?? null,
    parts: cp.parts.map(serializePart),
    ...(cp.pendingPublication ? { pendingPublication: { ...cp.pendingPublication } } : {}),
    ...(cp.publicationState ? { publicationState: { ...cp.publicationState } } : {}),
    publications,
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
  const seen = new Set<number>();
  for (const part of parts) {
    if (part.partIndex >= partsMeta.length || seen.has(part.partIndex)) return false;
    seen.add(part.partIndex);
    const meta = partsMeta[part.partIndex];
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

  constructor(checkpointDir: string) {
    this.checkpointDir = checkpointDir;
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
      const error = Object.assign(new Error(`Checkpoint de upload corrompido: ${targetPath}`), {
        code: 'ECHECKPOINTCORRUPT',
        cause,
      });
      throw error;
    }

    const checkpoint = parseCheckpoint(parsed);
    if (!checkpoint) {
      throw Object.assign(new Error(`Checkpoint de upload inválido: ${targetPath}`), {
        code: 'ECHECKPOINTCORRUPT',
      });
    }
    return checkpoint;
  }

  /** Returns unresolved SendMedia journals so scheduler leases can be restored before dispatch. */
  async listUnresolvedPublications(): Promise<Array<{ reqPath: string; fileId: string; publications: PublicationJournalState[] }>> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.checkpointDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const unresolved: Array<{ reqPath: string; fileId: string; publications: PublicationJournalState[] }> = [];
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const raw = await fs.promises.readFile(path.join(this.checkpointDir, name), 'utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(raw) as unknown; }
      catch (cause) { throw Object.assign(new Error(`Checkpoint corrompido durante restauração de leases: ${name}`), { code: 'ECHECKPOINTCORRUPT', cause }); }
      const checkpoint = parseCheckpoint(parsed);
      if (!checkpoint) throw Object.assign(new Error(`Checkpoint inválido durante restauração de leases: ${name}`), { code: 'ECHECKPOINTCORRUPT' });
      const publications = (checkpoint.publications ?? []).filter((item) => item.status === 'sending' || item.status === 'unknown');
      if (publications.length) unresolved.push({ reqPath: checkpoint.reqPath, fileId: checkpoint.fileId, publications });
    }
    return unresolved;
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


  /** Serializes journal mutations across concurrent writers and reloads the latest durable state. */
  private async mutate(reqPath: string, update: (checkpoint: UploadCheckpoint) => UploadCheckpoint): Promise<void> {
    await withJournalMutationLock(this.filePathFor(reqPath), reqPath, async () => {
      const current = await this.load(reqPath);
      if (!current) throw Object.assign(new Error('Checkpoint ausente durante muta??o transacional.'), { code: 'ECHECKPOINTMISSING' });
      await this.save(update(current));
    });
  }

  async updatePublication(reqPath: string, publication: PublicationJournalState): Promise<void> {
    const parsed = parsePublicationState(publication);
    if (!parsed) throw Object.assign(new Error('Identidade de publica??o inv?lida.'), { code: 'ECHECKPOINTINVALID' });
    await this.mutate(reqPath, (current) => {
      const publications = [...(current.publications ?? [])];
      const index = publications.findIndex((item) => item.partIndex === parsed.partIndex);
      if (index >= 0) {
        const previous = publications[index];
        const safeOwnerReassignment = previous.status === 'rejected' && parsed.status === 'prepared';
        if ((!safeOwnerReassignment && previous.ownerId !== parsed.ownerId)
          || (previous.randomId !== undefined && previous.randomId !== parsed.randomId)
          || (!safeOwnerReassignment && previous.reservationId !== undefined && previous.reservationId !== parsed.reservationId)) {
          throw Object.assign(new Error('Identidade/owner da publica??o n?o pode ser substitu?da sem rejei??o RPC definitiva.'), { code: 'ECHECKPOINTTRANSITION' });
        }
        const allowed: Record<PublicationJournalStatus, readonly PublicationJournalStatus[]> = {
          prepared: ['prepared', 'sending', 'unknown', 'rejected', 'confirmed', 'committed'],
          sending: ['sending', 'unknown', 'rejected', 'confirmed', 'committed'],
          unknown: ['unknown', 'sending', 'confirmed', 'committed'],
          rejected: ['rejected', 'prepared'],
          confirmed: ['confirmed', 'committed'],
          committed: ['committed'],
        };
        if (!allowed[previous.status].includes(parsed.status)) {
          throw Object.assign(new Error('Transi??o inv?lida: ' + previous.status + ' -> ' + parsed.status), { code: 'ECHECKPOINTTRANSITION' });
        }
        if ((previous.status === 'confirmed' || previous.status === 'committed') && parsed.msgId !== previous.msgId) {
          throw Object.assign(new Error('msgId confirmado n?o pode mudar.'), { code: 'ECHECKPOINTTRANSITION' });
        }
        publications[index] = { ...previous, ...parsed };
      } else {
        if (parsed.status !== 'prepared' && parsed.status !== 'unknown') {
          throw Object.assign(new Error('Publica??o deve iniciar em prepared.'), { code: 'ECHECKPOINTTRANSITION' });
        }
        publications.push(parsed);
      }
      publications.sort((a, b) => a.partIndex - b.partIndex);
      return {
        ...current,
        v: 2,
        publications,
        pendingPublication: { partIndex: parsed.partIndex, ownerId: parsed.ownerId, ...(parsed.reservationId ? { reservationId: parsed.reservationId } : {}) },
        publicationState: parsed,
      };
    });
  }

  async commitPublication(reqPath: string, part: CheckpointPart): Promise<void> {
    await this.mutate(reqPath, (current) => {
      const publications = [...(current.publications ?? [])];
      const index = publications.findIndex((item) => item.partIndex === part.partIndex);
      const existing = current.parts.find((item) => item.partIndex === part.partIndex);
      if (existing && (existing.msgId !== part.msgId || existing.encSize !== part.encSize || existing.plainSize !== part.plainSize)) {
        throw Object.assign(new Error('Parte j? commitada com conte?do divergente.'), { code: 'ECHECKPOINTTRANSITION' });
      }
      if (index >= 0 && publications[index].status === 'committed' && existing) return current;
      if (index < 0 || publications[index].status !== 'confirmed' || publications[index].msgId !== part.msgId) {
        throw Object.assign(new Error('Commit exige publica??o confirmada com o mesmo msgId.'), { code: 'ECHECKPOINTTRANSITION' });
      }
      const parts = existing ? [...current.parts] : [...current.parts, serializePart(part)];
      parts.sort((a, b) => a.partIndex - b.partIndex);
      publications[index] = { ...publications[index], status: 'committed' };
      return {
        ...current,
        v: 2,
        parts,
        publications,
        ...(current.publicationState?.partIndex === part.partIndex ? { publicationState: publications[index] } : {}),
        ...(current.pendingPublication?.partIndex === part.partIndex ? { pendingPublication: undefined } : {}),
      };
    });
  }

  async remove(reqPath: string): Promise<void> {
    await fs.promises.rm(this.filePathFor(reqPath), { force: true });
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
