'use strict';
// Durable idempotency journal for Telegram messages published after multipart upload.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');

export interface PublicationPartCheckpointRef {
  fileId: string;
  ownerId: string;
  dcId: number;
}

export interface PublicationRecord {
  v: 1;
  operationId: string;
  randomId: string;
  ownerId: string;
  ownerFingerprint: string;
  peerFingerprint: string;
  state: 'pending' | 'confirmed';
  publicationStatus?: 'prepared' | 'sending' | 'unknown' | 'confirmed';
  msgId?: number;
  partCheckpoint?: PublicationPartCheckpointRef;
  updatedAt: number;
}

const MAX_SIGNED_64 = 1n << 63n;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isValidRandomId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return false;
  return BigInt(value) < MAX_SIGNED_64;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parsePartCheckpointRef(value: unknown): PublicationPartCheckpointRef | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (typeof value.fileId !== 'string' || !value.fileId) return null;
  if (typeof value.ownerId !== 'string' || !value.ownerId) return null;
  if (!Number.isSafeInteger(value.dcId) || (value.dcId as number) < 0) return null;
  return { fileId: value.fileId, ownerId: value.ownerId, dcId: value.dcId as number };
}

function parseRecord(value: unknown): PublicationRecord | null {
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.operationId !== 'string' || !value.operationId) return null;
  if (!isValidRandomId(value.randomId)) return null;
  if (typeof value.ownerId !== 'string' || !value.ownerId) return null;
  if (!isSha256Hex(value.ownerFingerprint) || !isSha256Hex(value.peerFingerprint)) return null;
  if (value.state !== 'pending' && value.state !== 'confirmed') return null;
  if (value.publicationStatus !== undefined && !['prepared', 'sending', 'unknown', 'confirmed'].includes(String(value.publicationStatus))) return null;
  if (value.state === 'confirmed' && (!Number.isSafeInteger(value.msgId) || (value.msgId as number) < 1)) return null;
  if (value.updatedAt !== undefined && (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt))) return null;
  const partCheckpoint = parsePartCheckpointRef(value.partCheckpoint);
  if (partCheckpoint === null) return null;
  return {
    v: 1,
    operationId: value.operationId,
    randomId: value.randomId,
    ownerId: value.ownerId,
    ownerFingerprint: value.ownerFingerprint,
    peerFingerprint: value.peerFingerprint,
    state: value.state,
    ...(value.publicationStatus ? { publicationStatus: value.publicationStatus as PublicationRecord['publicationStatus'] } : {}),
    ...(value.state === 'confirmed' ? { msgId: value.msgId as number } : {}),
    ...(partCheckpoint ? { partCheckpoint } : {}),
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
  };
}

export class UploadPublicationJournal {
  private readonly preparing = new Map<string, Promise<PublicationRecord>>();
  private readonly changingOwners = new Map<string, Promise<PublicationRecord>>();

  constructor(readonly directory: string, private readonly now: () => number = Date.now) {}

  private filePath(operationId: string): string {
    return path.join(this.directory, `${sha256Hex(operationId)}.publication.json`);
  }

  async load(operationId: string): Promise<PublicationRecord | null> {
    let body: string;
    try {
      body = await fs.promises.readFile(this.filePath(operationId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
    const record = parseRecord(JSON.parse(body) as unknown);
    if (!record || record.operationId !== operationId) {
      throw new Error(`Journal de publicação inválido; recuperação bloqueada: ${operationId}`);
    }
    return record;
  }

  async prepare(
    operationId: string,
    ownerId: string,
    randomId: string,
    ownerFingerprint = sha256Hex(ownerId),
    peerFingerprint = sha256Hex('peer-unknown'),
  ): Promise<PublicationRecord> {
    const active = this.preparing.get(operationId);
    if (active) return active;
    if (!isValidRandomId(randomId)) {
      throw new Error(`randomId de publicação inválido: ${operationId}`);
    }
    const pending = this._loadOrCreate(operationId, ownerId, randomId, ownerFingerprint, peerFingerprint);
    this.preparing.set(operationId, pending);
    try {
      return await pending;
    } finally {
      if (this.preparing.get(operationId) === pending) this.preparing.delete(operationId);
    }
  }

  private async _loadOrCreate(
    operationId: string,
    ownerId: string,
    randomId: string,
    ownerFingerprint: string,
    peerFingerprint: string,
  ): Promise<PublicationRecord> {
    const existing = await this.load(operationId);
    if (existing) return existing;
    const record: PublicationRecord = {
      v: 1,
      operationId,
      randomId,
      ownerId,
      ownerFingerprint,
      peerFingerprint,
      state: 'pending',
      publicationStatus: 'prepared',
      updatedAt: this.now(),
    };
    await this.save(record);
    return record;
  }

  async changeOwner(
    record: PublicationRecord,
    ownerId: string,
    ownerFingerprint = sha256Hex(ownerId),
  ): Promise<PublicationRecord> {
    const active = this.changingOwners.get(record.operationId);
    if (active) return active;
    const pending = this._changeOwner(record, ownerId, ownerFingerprint);
    this.changingOwners.set(record.operationId, pending);
    try {
      return await pending;
    } finally {
      if (this.changingOwners.get(record.operationId) === pending) this.changingOwners.delete(record.operationId);
    }
  }

  private async _changeOwner(
    record: PublicationRecord,
    ownerId: string,
    ownerFingerprint = sha256Hex(ownerId),
  ): Promise<PublicationRecord> {
    if (record.state !== 'pending') throw new Error('Não é permitido trocar o owner de uma publicação confirmada.');
    if (record.publicationStatus !== 'prepared') {
      throw Object.assign(new Error('Publicação já pode ter sido enviada; owner não pode ser migrado sem reconciliação.'), { code: 'EPUBLICATIONAMBIGUOUS', isMediaCommitAmbiguous: true });
    }
    const updated: PublicationRecord = { ...record, ownerId, ownerFingerprint, publicationStatus: 'prepared', updatedAt: this.now() };
    delete updated.partCheckpoint;
    await this.save(updated);
    return updated;
  }

  async markSending(record: PublicationRecord): Promise<PublicationRecord> {
    if (record.state !== 'pending' || record.publicationStatus === 'unknown') {
      throw Object.assign(new Error('Estado de publicação não permite iniciar novo envio.'), { code: 'EPUBLICATIONAMBIGUOUS', isMediaCommitAmbiguous: true });
    }
    const updated: PublicationRecord = { ...record, publicationStatus: 'sending', updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async markRejected(record: PublicationRecord): Promise<PublicationRecord> {
    if (record.state !== 'pending' || record.publicationStatus !== 'sending') {
      throw Object.assign(new Error('Rejeição não comprova estado recuperável da publicação.'), { code: 'EPUBLICATIONAMBIGUOUS', isMediaCommitAmbiguous: true });
    }
    const updated: PublicationRecord = { ...record, publicationStatus: 'prepared', updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async markUnknown(record: PublicationRecord): Promise<PublicationRecord> {
    if (record.state !== 'pending') return record;
    const updated: PublicationRecord = { ...record, publicationStatus: 'unknown', updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async attachPartCheckpoint(record: PublicationRecord, partCheckpoint: PublicationPartCheckpointRef): Promise<PublicationRecord> {
    if (record.state !== 'pending') throw new Error('Não é permitido alterar checkpoint de uma publicação confirmada.');
    const updated: PublicationRecord = { ...record, partCheckpoint: { ...partCheckpoint }, updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async confirm(record: PublicationRecord, msgId: number): Promise<PublicationRecord> {
    if (!Number.isSafeInteger(msgId) || msgId < 1) {
      throw new Error(`msgId inválido ao confirmar publicação: ${record.operationId}`);
    }
    if (record.state === 'confirmed' && record.msgId !== msgId) {
      throw new Error(`Publicação já confirmada com msgId diferente (${record.msgId} !== ${msgId}): ${record.operationId}`);
    }
    const current = await this.load(record.operationId);
    if (current?.state === 'confirmed' && current.msgId !== msgId) {
      throw new Error(`Publicação já confirmada com msgId diferente (${current.msgId} !== ${msgId}): ${record.operationId}`);
    }
    if (current?.state === 'confirmed' && current.msgId === msgId) return current;
    const updated: PublicationRecord = { ...record, state: 'confirmed', publicationStatus: 'confirmed', msgId, updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async acknowledge(operationId: string): Promise<void> {
    const record = await this.load(operationId);
    if (record?.state === 'confirmed') await fs.promises.rm(this.filePath(operationId), { force: true });
  }

  /** Enumerates valid confirmed publications; malformed records remain untouched for diagnosis. */
  async listConfirmed(): Promise<PublicationRecord[]> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.promises.readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    const records: PublicationRecord[] = [];
    for (const entry of entries) {
      const record = await this._readConfirmedEntry(entry);
      if (record) records.push(record);
    }
    return records;
  }

  private async _readConfirmedEntry(entry: import('node:fs').Dirent): Promise<PublicationRecord | null> {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.publication\.json$/.test(entry.name)) return null;
    try {
      const filePath = path.join(this.directory, entry.name);
      const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as unknown;
      const record = parseRecord(raw);
      if (!record || this.filePath(record.operationId) !== filePath) return null;
      return record.state === 'confirmed' ? record : null;
    } catch {
      // Preserve malformed or unreadable journals; never auto-delete them.
      return null;
    }
  }

  /** Remove only abandoned atomic-write temp files; never infer that a publication is safe to forget. */
  async cleanupStaleTemporaryFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.promises.readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
      throw error;
    }
    const cutoff = this.now() - Math.max(0, maxAgeMs);
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp') || !entry.name.includes('.publication.json.')) continue;
      const target = path.join(this.directory, entry.name);
      const stat = await fs.promises.stat(target).catch(() => null);
      if (!stat || stat.mtimeMs > cutoff) continue;
      await fs.promises.rm(target, { force: true });
      removed++;
    }
    return removed;
  }

  private async save(record: PublicationRecord): Promise<void> {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const target = this.filePath(record.operationId);
    const temp = `${target}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
    try {
      await fs.promises.writeFile(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(temp, target);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
