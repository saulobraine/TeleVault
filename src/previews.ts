'use strict';
// Preview cache: stores only the first chunk (1 MiB) of each file (and last chunk for videos)
// so Windows Explorer renders thumbnails, icons, and metadata without downloading full files.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LIMIT_BYTES = 1024 * 1024 * 1024;
const TRIM_TARGET_RATIO = 0.85;

class PreviewCache {
  constructor(dir, limitBytes) {
    this.dir = dir;
    this.limitBytes = limitBytes || DEFAULT_LIMIT_BYTES;
    this.totalBytes = 0;
    this.entries = new Map();
    this.ready = this._loadAll();
    this.pronto = this.ready;
  }

  async _loadAll() {
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      const names = await fsp.readdir(this.dir);
      for (const name of names) {
        await this._registerExistingFile(name);
      }
    } catch {}
  }

  async _registerExistingFile(name) {
    if (!name.endsWith('.bin')) {
      fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
      return;
    }
    try {
      const st = await fsp.stat(path.join(this.dir, name));
      this.entries.set(name, { size: st.size, lastUsedAt: st.mtimeMs });
      this.totalBytes += st.size;
    } catch {}
  }

  buildFileName(key, offset) {
    return `${crypto.createHash('sha1').update(`${key}@${offset}`).digest('hex')}.bin`;
  }

  async read(key, offset) {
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

  async write(key, offset, buf) {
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

  _recordEntry(name, size) {
    if (this.entries.has(name)) return;
    this.entries.set(name, { size, lastUsedAt: Date.now() });
    this.totalBytes += size;
  }

  async remove(key, offset) {
    await this.ready;
    const name = this.buildFileName(key, offset);
    const entry = this.entries.get(name);
    if (!entry) return false;
    this.entries.delete(name);
    this.totalBytes = Math.max(0, this.totalBytes - entry.size);
    await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    return true;
  }

  async _trimExcess() {
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const targetBytes = this.limitBytes * TRIM_TARGET_RATIO;
    for (const [name, entry] of sorted) {
      if (this.totalBytes <= targetBytes) break;
      this.entries.delete(name);
      this.totalBytes = Math.max(0, this.totalBytes - entry.size);
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
  }

  async clear() {
    await this.ready;
    for (const name of this.entries.keys()) {
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  info() {
    return { arquivos: this.entries.size, bytes: this.totalBytes, limite: this.limitBytes };
  }

  ler(key, offset) { return this.read(key, offset); }
  gravar(key, offset, buf) { return this.write(key, offset, buf); }
  remover(key, offset) { return this.remove(key, offset); }
  limpar() { return this.clear(); }
}

module.exports = { PreviewCache, Previas: PreviewCache };
