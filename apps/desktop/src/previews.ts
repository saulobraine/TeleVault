'use strict';
// Preview cache: stores only the first chunk (1 MiB) of each file (and last chunk for videos)
// so Windows Explorer renders thumbnails, icons, and metadata without downloading full files.
import fs = require('node:fs');
import fsp = require('node:fs/promises');
import path = require('node:path');
import crypto = require('node:crypto');

const DEFAULT_LIMIT_BYTES = 1024 * 1024 * 1024;
const TRIM_TARGET_RATIO = 0.85;

interface CacheEntry {
  size: number;
  lastUsedAt: number;
}

export class PreviewCache {
  public readonly dir: string;
  public readonly limitBytes: number;
  public totalBytes: number;
  public readonly entries: Map<string, CacheEntry>;
  public readonly ready: Promise<void>;
  public readonly pronto: Promise<void>;

  constructor(dir: string, limitBytes?: number) {
    this.dir = dir;
    this.limitBytes = limitBytes || DEFAULT_LIMIT_BYTES;
    this.totalBytes = 0;
    this.entries = new Map();
    this.ready = this._loadAll();
    this.pronto = this.ready;
  }

  private async _loadAll(): Promise<void> {
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      const names = await fsp.readdir(this.dir);
      for (const name of names) {
        await this._registerExistingFile(name);
      }
    } catch {
      // Ignore load errors
    }
  }

  private async _registerExistingFile(name: string): Promise<void> {
    if (!name.endsWith('.bin')) {
      fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
      return;
    }
    try {
      const st = await fsp.stat(path.join(this.dir, name));
      this.entries.set(name, { size: st.size, lastUsedAt: st.mtimeMs });
      this.totalBytes += st.size;
    } catch {
      // Ignore stat errors
    }
  }

  buildFileName(key: string, offset: number): string {
    return `${crypto.createHash('sha1').update(`${key}@${offset}`).digest('hex')}.bin`;
  }

  async read(key: string, offset: number): Promise<Buffer | null> {
    await this.ready;
    const name = this.buildFileName(key, offset);
    const entry = this.entries.get(name);
    if (!entry) return null;
    try {
      const buf = await fsp.readFile(path.join(this.dir, name));
      entry.lastUsedAt = Date.now();
      return buf;
    } catch {
      this.entries.delete(name);
      this.totalBytes = Math.max(0, this.totalBytes - entry.size);
      return null;
    }
  }

  async write(key: string, offset: number, buf: Buffer): Promise<void> {
    await this.ready;
    const name = this.buildFileName(key, offset);
    if (this.entries.has(name)) return;
    const tmp = path.join(this.dir, `${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, path.join(this.dir, name));
      this._recordEntry(name, buf.length);
      if (this.totalBytes > this.limitBytes) await this._trimExcess();
    } catch {
      fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  private _recordEntry(name: string, size: number): void {
    if (this.entries.has(name)) return;
    this.entries.set(name, { size, lastUsedAt: Date.now() });
    this.totalBytes += size;
  }

  async remove(key: string, offset: number): Promise<boolean> {
    await this.ready;
    const name = this.buildFileName(key, offset);
    const entry = this.entries.get(name);
    if (!entry) return false;
    this.entries.delete(name);
    this.totalBytes = Math.max(0, this.totalBytes - entry.size);
    await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    return true;
  }

  private async _trimExcess(): Promise<void> {
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const targetBytes = this.limitBytes * TRIM_TARGET_RATIO;
    for (const [name, entry] of sorted) {
      if (this.totalBytes <= targetBytes) break;
      this.entries.delete(name);
      this.totalBytes = Math.max(0, this.totalBytes - entry.size);
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
  }

  async clear(): Promise<void> {
    await this.ready;
    for (const name of this.entries.keys()) {
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  info(): { arquivos: number; bytes: number; limite: number } {
    return { arquivos: this.entries.size, bytes: this.totalBytes, limite: this.limitBytes };
  }

  // Compatibility aliases
  ler(key: string, offset: number): Promise<Buffer | null> { return this.read(key, offset); }
  gravar(key: string, offset: number, buf: Buffer): Promise<void> { return this.write(key, offset, buf); }
  remover(key: string, offset: number): Promise<boolean> { return this.remove(key, offset); }
  limpar(): Promise<void> { return this.clear(); }
}

export const Previas = PreviewCache;