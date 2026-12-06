'use strict';

import fs = require('node:fs');
import path = require('node:path');

export type PinState = 'unspecified' | 'pinned' | 'unpinned' | 'excluded';
export type JournalEntryType = 'file' | 'dir';

export interface SyncJournalEntry {
  path: string;
  type: JournalEntryType;
  remoteFileId: string | null;
  size: number;
  remoteMtimeMs: number;
  localFileId: string | null;
  lastUsn: number;
  localMtimeMs: number;
  pinState: PinState;
  hydrated: boolean;
  inSync: boolean;
  lastError: string | null;
  conflictOrigin: string | null;
}

interface SyncJournalSnapshot {
  journalId: string | null;
  lastUsn: number;
  entries: Record<string, SyncJournalEntry>;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export class SyncJournalStore {
  private readonly _filePath: string;
  private _journalId: string | null = null;
  private _lastUsn = 0;
  private readonly _entries = new Map<string, SyncJournalEntry>();

  constructor(filePath: string) {
    this._filePath = filePath;
    this._load();
  }

  get journalId(): string | null {
    return this._journalId;
  }

  get lastUsn(): number {
    return this._lastUsn;
  }

  setJournalMeta(journalId: string | null, lastUsn: number): void {
    this._journalId = journalId;
    this._lastUsn = lastUsn;
  }

  get(relPath: string): SyncJournalEntry | undefined {
    return this._entries.get(normalizeRelPath(relPath));
  }

  list(): SyncJournalEntry[] {
    return Array.from(this._entries.values());
  }

  findByLocalFileId(localFileId: string): SyncJournalEntry | undefined {
    if (!localFileId) return undefined;
    for (const entry of this._entries.values()) {
      if (entry.localFileId === localFileId) return entry;
    }
    return undefined;
  }

  upsert(entry: SyncJournalEntry): void {
    const key = normalizeRelPath(entry.path);
    this._entries.set(key, { ...entry, path: key });
  }

  rename(fromPath: string, toPath: string): void {
    const fromKey = normalizeRelPath(fromPath);
    const toKey = normalizeRelPath(toPath);
    const existing = this._entries.get(fromKey);
    if (!existing) return;
    this._entries.delete(fromKey);
    this._entries.set(toKey, { ...existing, path: toKey });
  }

  remove(relPath: string): void {
    this._entries.delete(normalizeRelPath(relPath));
  }

  save(): void {
    const dir = path.dirname(this._filePath);
    fs.mkdirSync(dir, { recursive: true });
    const snapshot: SyncJournalSnapshot = {
      journalId: this._journalId,
      lastUsn: this._lastUsn,
      entries: Object.fromEntries(this._entries.entries()),
    };
    const tmpPath = `${this._filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this._filePath);
  }

  private _load(): void {
    if (!fs.existsSync(this._filePath)) return;
    try {
      const raw = fs.readFileSync(this._filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SyncJournalSnapshot>;
      this._journalId = typeof parsed.journalId === 'string' ? parsed.journalId : null;
      this._lastUsn = typeof parsed.lastUsn === 'number' ? parsed.lastUsn : 0;
      if (!parsed.entries || typeof parsed.entries !== 'object') return;
      for (const [key, value] of Object.entries(parsed.entries)) {
        this._entries.set(normalizeRelPath(key), value);
      }
    } catch {
      // Corrupt or unreadable journal starts clean; next boot discovery reconciles.
    }
  }
}
