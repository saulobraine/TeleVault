'use strict';
// Virtual drive index: maps normalized folder/file paths to Telegram message parts.
const fs = require('fs');
const path = require('path');
const brand = require('./brand');

function normalizePath(p) {
  const raw = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

const keyOf = (p) => normalizePath(p).toLowerCase();

const parentOf = (p) => {
  const n = normalizePath(p);
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
};

const baseOf = (p) => {
  const n = normalizePath(p);
  return n.slice(n.lastIndexOf('/') + 1);
};

function partTag(part) {
  if (!part.chat) return `tdc:${part.msgId}`;
  const prefixMap = { self: 'self', channel: 'c', chat: 'g' };
  const kind = prefixMap[part.chat.type] || 'u';
  const scope = part.chat.type === 'self' ? 'self' : `${kind}${part.chat.id}`;
  return `${scope}:${part.msgId}`;
}

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.fromJSON(data);
      return true;
    } catch {
      return false;
    }
  }

  fromJSON(data) {
    this._reset();
    this.rev = data.rev || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const sorted = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const node of sorted) {
      if (node.path !== '/') this._insert(node);
    }
  }

  toJSON() {
    const meta = this.meta && typeof this.meta === 'object' ? { ...this.meta } : {};
    if (meta.vault && typeof meta.vault === 'object') {
      const { masterKey: _drop, ...safeVault } = meta.vault;
      meta.vault = safeVault;
    }
    return { app: brand.appSlug, version: 1, rev: this.rev, savedAt: Date.now(), nodes: [...this.nodes.values()], meta };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const parentPath = parentOf(node.path);
    const pk = keyOf(parentPath);
    if (!this.nodes.has(pk)) this.mkdirp(parentPath, true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 500);
    if (this.onChange) this.onChange();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()));
    fs.renameSync(tmp, this.file);
  }

  get(p) {
    return this.nodes.get(keyOf(p)) || null;
  }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean);
  }

  mkdirp(p, silent) {
    const n = normalizePath(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('Existe um arquivo com esse nome'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    this._markChanged(silent);
    return node;
  }

  _markChanged(silent) {
    if (silent) { this.rev++; return; }
    this.changed();
  }

  mkdir(p) {
    const n = normalizePath(p);
    if (this.get(n)) throw Object.assign(new Error('Já existe'), { code: 'EEXIST' });
    this._requireParentDir(n, 'Pasta pai não existe');
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  _requireParentDir(normalizedPath, message) {
    const parent = this.get(parentOf(normalizedPath));
    if (!parent || parent.type !== 'dir') {
      throw Object.assign(new Error(message), { code: 'ENOENT' });
    }
    return parent;
  }

  putFile(p, { size, parts, mtime, fileId, wrappedKey }) {
    const n = normalizePath(p);
    this._requireParentDir(n, 'Pasta pai não existe');
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('É uma pasta'), { code: 'EISDIR' });
    const now = Date.now();
    const node = {
      path: old ? old.path : n,
      type: 'file',
      size,
      parts,
      mtime: mtime || now,
      ctime: old ? old.ctime : now,
    };
    if (fileId) node.fileId = fileId;
    if (wrappedKey) node.wrappedKey = wrappedKey;
    this._upsertFileNode(n, old, node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  _upsertFileNode(normalizedPath, existing, node) {
    if (existing) { this.nodes.set(keyOf(normalizedPath), node); return; }
    this._insert(node);
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Não pode apagar a raiz'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Não encontrado'), { code: 'ENOENT' });
    const removed = [];
    this._removeSubtree(k, removed);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  _removeSubtree(key, removed) {
    const nd = this.nodes.get(key);
    if (!nd) return;
    if (nd.type === 'dir') this._removeChildren(key, removed);
    if (nd.type !== 'dir') removed.push(...(nd.parts || []));
    this.nodes.delete(key);
    this.children.delete(key);
  }

  _removeChildren(dirKey, removed) {
    for (const childKey of [...(this.children.get(dirKey) || [])]) {
      this._removeSubtree(childKey, removed);
    }
  }

  _collectSubtree(key, items = []) {
    const nd = this.nodes.get(key);
    if (!nd) return items;
    items.push(nd);
    if (nd.type !== 'dir') return items;
    for (const childKey of this.children.get(key) || []) {
      this._collectSubtree(childKey, items);
    }
    return items;
  }

  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = normalizePath(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    this._assertNotSelfDescendant(from, dst);
    this._requireParentDir(dst, 'Pasta destino não existe');
    const removed = this._removeConflictIfAllowed(from, dst, overwrite);
    this._relocateSubtree(from, src.path, dst);
    this.changed();
    return removed;
  }

  _assertNotSelfDescendant(from, dst) {
    const dstKey = keyOf(dst);
    const srcKey = keyOf(from);
    if ((dstKey + '/').startsWith(srcKey + '/') && dstKey !== srcKey) {
      throw Object.assign(new Error('Não pode mover para dentro de si mesmo'), { code: 'EINVAL' });
    }
  }

  _removeConflictIfAllowed(from, dst, overwrite) {
    const existing = this.get(dst);
    if (!existing || keyOf(dst) === keyOf(from)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  _relocateSubtree(from, srcPath, dst) {
    const srcKey = keyOf(from);
    const items = this._collectSubtree(srcKey);
    for (const nd of items) {
      this.nodes.delete(keyOf(nd.path));
      this.children.delete(keyOf(nd.path));
    }
    this.children.get(keyOf(parentOf(srcPath)))?.delete(srcKey);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
    }
  }

  copy(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = normalizePath(to);
    const removed = this._removeTargetIfAllowed(dst, overwrite);
    const items = this._collectSubtree(keyOf(from));
    for (const nd of items) {
      const cloned = JSON.parse(JSON.stringify(nd));
      cloned.path = dst + nd.path.slice(src.path.length);
      this._insert(cloned);
    }
    this.changed();
    return removed;
  }

  _removeTargetIfAllowed(dst, overwrite) {
    if (!this.get(dst)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  usedTags() {
    const tags = new Set();
    for (const node of this.nodes.values()) {
      if (node.type === 'file') this._collectPartTags(node.parts, tags);
    }
    return tags;
  }

  _collectPartTags(parts, tags) {
    for (const pt of parts || []) tags.add(partTag(pt));
  }

  stats() {
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    for (const node of this.nodes.values()) {
      if (node.type === 'file') { files++; bytes += node.size || 0; continue; }
      dirs++;
    }
    return { files, dirs: dirs - 1, bytes };
  }
}

module.exports = {
  IndexStore,
  normalizePath,
  norm: normalizePath,
  keyOf,
  parentOf,
  baseOf,
  partTag,
  tagParte: partTag,
};
