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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * An entry loaded from disk is untrusted: discovery compares size/mtime
 * against it on every boot, so a malformed entry manufactures a phantom
 * local edit forever. Malformed entries are dropped at load; valid
 * siblings survive untouched.
 */
function isValidJournalEntry(value: unknown): value is SyncJournalEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as SyncJournalEntry;
  if (typeof entry.path !== 'string' || !entry.path) return false;
  if (entry.type !== 'file' && entry.type !== 'dir') return false;
  if (!isFiniteNumber(entry.size) || entry.size < 0) return false;
  if (!isFiniteNumber(entry.remoteMtimeMs) || !isFiniteNumber(entry.localMtimeMs)) return false;
  if (!isFiniteNumber(entry.lastUsn)) return false;
  if (entry.remoteFileId !== null && typeof entry.remoteFileId !== 'string') return false;
  if (entry.localFileId !== null && entry.localFileId !== undefined && typeof entry.localFileId !== 'string') return false;
  return true;
}

export class SyncJournalStore {
  private readonly _filePath: string;
  private _journalId: string | null = null;
  private _lastUsn = 0;
  private readonly _entries = new Map<string, SyncJournalEntry>();
  private _saveChain: Promise<void> = Promise.resolve();
  private _saveDirty = false;

  constructor(filePath: string) {
    this._filePath = filePath;
    this._sweepOrphanTmps();
    this._load();
  }

  /**
   * Boot sweep: a SIGKILL between writeFileSync(tmp) and renameSync in save()
   * leaves `${file}.${pid}.${ts}.tmp` behind forever — nothing else removes it.
   * Strict prefix match keeps foreign files and directories untouched; main
   * journal is never touched. Same pattern as orphan-journal boot sweep.
   */
  private _sweepOrphanTmps(): void {
    const dir = path.dirname(this._filePath);
    const prefix = `${path.basename(this._filePath)}.`;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.rmSync(candidate, { force: true });
      } catch {
        // Best-effort: next boot retries; load must not fail over a stray temp.
      }
    }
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

  save(): Promise<void> {
    this._saveDirty = true;
    const run = this._saveChain
      .then(async () => {
        if (!this._saveDirty) return;
        this._saveDirty = false;
        // Snapshot at write time so a later save() coalesced into this run is not lost.
        const snapshot: SyncJournalSnapshot = {
          journalId: this._journalId,
          lastUsn: this._lastUsn,
          entries: Object.fromEntries(this._entries.entries()),
        };
        const dir = path.dirname(this._filePath);
        await fs.promises.mkdir(dir, { recursive: true });
        const tmpPath = `${this._filePath}.${process.pid}.${Date.now()}.tmp`;
        await fs.promises.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
        await fs.promises.rename(tmpPath, this._filePath);
      })
      .catch(() => {});
    this._saveChain = run;
    return run;
  }

  async flush(): Promise<void> {
    for (;;) {
      const chain = this._saveChain;
      await chain;
      if (chain === this._saveChain && !this._saveDirty) return;
    }
  }

  saveSync(): void {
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

  async loadAsync(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this._filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SyncJournalSnapshot>;
      this._journalId = typeof parsed.journalId === 'string' ? parsed.journalId : null;
      this._lastUsn = typeof parsed.lastUsn === 'number' ? parsed.lastUsn : 0;
      if (!parsed.entries || typeof parsed.entries !== 'object') return;
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (isValidJournalEntry(value)) this._entries.set(normalizeRelPath(key), value);
      }
    } catch {
      // Corrupt or unreadable journal starts clean; next boot discovery reconciles.
    }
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
        if (isValidJournalEntry(value)) this._entries.set(normalizeRelPath(key), value);
      }
    } catch {
      // Corrupt or unreadable journal starts clean; next boot discovery reconciles.
    }
  }
}
