'use strict';
// Durable idempotency journal for Telegram messages published after multipart upload.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');

export interface PublicationRecord {
  v: 1;
  operationId: string;
  randomId: string;
  ownerId: string;
  ownerFingerprint: string;
  peerFingerprint: string;
  state: 'pending' | 'confirmed';
  msgId?: number;
  partCheckpoint?: { fileId: string; ownerId: string; dcId: number };
  updatedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(value: unknown): PublicationRecord | null {
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.operationId !== 'string' || !value.operationId) return null;
  if (typeof value.randomId !== 'string' || !/^-?\d+$/.test(value.randomId)) return null;
  if (typeof value.ownerId !== 'string' || !value.ownerId) return null;
  if (typeof value.ownerFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.ownerFingerprint)) return null;
  if (typeof value.peerFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.peerFingerprint)) return null;
  if (value.state !== 'pending' && value.state !== 'confirmed') return null;
  if (value.state === 'confirmed' && (!Number.isSafeInteger(value.msgId) || (value.msgId as number) < 1)) return null;
  const rawCheckpoint = value.partCheckpoint;
  if (rawCheckpoint !== undefined && (!isRecord(rawCheckpoint) || typeof rawCheckpoint.fileId !== 'string' || !rawCheckpoint.fileId || typeof rawCheckpoint.ownerId !== 'string' || !rawCheckpoint.ownerId || !Number.isSafeInteger(rawCheckpoint.dcId) || (rawCheckpoint.dcId as number) < 0)) return null;
  return {
    v: 1,
    operationId: value.operationId,
    randomId: value.randomId,
    ownerId: value.ownerId,
    ownerFingerprint: value.ownerFingerprint,
    peerFingerprint: value.peerFingerprint,
    state: value.state,
    ...(value.state === 'confirmed' ? { msgId: value.msgId as number } : {}),
    ...(rawCheckpoint ? { partCheckpoint: { fileId: String(rawCheckpoint.fileId), ownerId: String(rawCheckpoint.ownerId), dcId: rawCheckpoint.dcId as number } } : {}),
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
  };
}

export class UploadPublicationJournal {
  private readonly preparing = new Map<string, Promise<PublicationRecord>>();

  constructor(readonly directory: string, private readonly now: () => number = Date.now) {}

  private filePath(operationId: string): string {
    const key = crypto.createHash('sha256').update(operationId, 'utf8').digest('hex');
    return path.join(this.directory, `${key}.publication.json`);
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
    if (!record || record.operationId !== operationId) throw new Error(`Journal de publicação inválido; recuperação bloqueada: ${operationId}`);
    return record;
  }

  async prepare(operationId: string, ownerId: string, randomId: string, ownerFingerprint = crypto.createHash('sha256').update(ownerId, 'utf8').digest('hex'), peerFingerprint = crypto.createHash('sha256').update('peer-unknown', 'utf8').digest('hex')): Promise<PublicationRecord> {
    const active = this.preparing.get(operationId);
    if (active) return active;
    const pending = (async () => {
      const existing = await this.load(operationId);
      if (existing) return existing;
      const record: PublicationRecord = {
        v: 1, operationId, randomId, ownerId, ownerFingerprint, peerFingerprint, state: 'pending', updatedAt: this.now(),
      };
      await this.save(record);
      return record;
    })();
    this.preparing.set(operationId, pending);
    try {
      return await pending;
    } finally {
      if (this.preparing.get(operationId) === pending) this.preparing.delete(operationId);
    }
  }

  async changeOwner(record: PublicationRecord, ownerId: string, ownerFingerprint = crypto.createHash('sha256').update(ownerId, 'utf8').digest('hex')): Promise<PublicationRecord> {
    if (record.state !== 'pending') throw new Error('Não é permitido trocar o owner de uma publicação confirmada.');
    const updated = { ...record, ownerId, ownerFingerprint, updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async attachPartCheckpoint(record: PublicationRecord, partCheckpoint: { fileId: string; ownerId: string; dcId: number }): Promise<PublicationRecord> {
    if (record.state !== 'pending') throw new Error('Não é permitido alterar checkpoint de uma publicação confirmada.');
    const updated: PublicationRecord = { ...record, partCheckpoint: { ...partCheckpoint }, updatedAt: this.now() };
    await this.save(updated);
    return updated;
  }

  async confirm(record: PublicationRecord, msgId: number): Promise<PublicationRecord> {
    const updated: PublicationRecord = { ...record, state: 'confirmed', msgId, updatedAt: this.now() };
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
    try { entries = await fs.promises.readdir(this.directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []; throw error; }
    const records: PublicationRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.publication\.json$/.test(entry.name)) continue;
      try {
        const raw = JSON.parse(await fs.promises.readFile(path.join(this.directory, entry.name), 'utf8')) as unknown;
        const record = parseRecord(raw);
        if (!record || this.filePath(record.operationId) !== path.join(this.directory, entry.name)) continue;
        if (record.state === 'confirmed') records.push(record);
      } catch { /* Preserve malformed/unreadable journals; never auto-delete them. */ }
    }
    return records;
  }

  /** Remove only abandoned atomic-write temp files; never infer that a publication is safe to forget. */
  async cleanupStaleTemporaryFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.promises.readdir(this.directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0; throw error; }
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
