'use strict';
// Virtual drive index: maps normalized folder/file paths to Telegram message parts.

import fs = require('fs');
import path = require('path');
import { keyOf, normalizePath, parentOf } from './paths';
import { applyIndexJson, serializeIndex } from './serialization';
import {
  assertNotSelfDescendant,
  collectPartTags,
  collectSubtree,
  relocateSubtree,
  removeSubtree,
  requireParentDir,
  resetTree,
  upsertFileNode,
} from './tree-ops';
import type { IndexJson, IndexMeta, IndexNode, IndexPart, IndexStats } from './types';

export type { IndexJson, IndexMeta, IndexNode, IndexPart, IndexStats };

export class IndexStore {
  file: string;
  nodes: Map<string, IndexNode>;
  children: Map<string, Set<string>>;
  rev: number;
  meta: IndexMeta;
  private onChange: (() => void) | null;
  private _notifyPending: boolean;
  private _writePromise: Promise<void> | null;
  private _payloadCache: { sig: string; json: string } | null;
  private _lastWrittenSig: string | null;
  private _saveError: unknown;
  private _saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(file: string) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.meta = {};
    this.onChange = null;
    this._saveTimer = undefined;
    this._notifyPending = false;
    this._writePromise = null;
    this._payloadCache = null;
    this._lastWrittenSig = null;
    this._saveError = null;
    this._reset();
  }

  _reset(): void {
    resetTree(this);
    this.meta = {};
  }

  getNode(key: string): IndexNode | undefined {
    return this.nodes.get(key);
  }

  hasNode(key: string): boolean {
    return this.nodes.has(key);
  }

  setNode(key: string, node: IndexNode): void {
    this.nodes.set(key, node);
  }

  deleteNode(key: string): void {
    this.nodes.delete(key);
    this.children.delete(key);
  }

  childKeys(key: string): string[] | undefined {
    const set = this.children.get(key);
    return set ? [...set] : undefined;
  }

  addChildKey(dirKey: string, key: string): void {
    this.children.get(dirKey)?.add(key);
  }

  removeChildKey(dirKey: string, key: string): void {
    this.children.get(dirKey)?.delete(key);
  }

  clearTree(): void {
    this.nodes.clear();
    this.children.clear();
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  allNodes(): IndexNode[] {
    return [...this.nodes.values()];
  }

  revision(): number {
    return this.rev;
  }

  metaSnapshot(): IndexMeta {
    // P2: clone profundo — mutadores reais alteram nested in-place
    // (index-sync-coordinator meta.sync.chats/pastas/ultimo, vault-manager
    // meta.vault) e nao podem vazar para quem recebeu o snapshot via toJSON().
    return JSON.parse(JSON.stringify(this.meta)) as IndexMeta;
  }

  replaceAll(rev: number, meta: IndexMeta): void {
    this.rev = rev;
    this.meta = meta;
  }

  load(onTiming?: (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number) => void): boolean {
    const timing = (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number): void => {
      try { onTiming?.(stage, event, elapsedMs); } catch { /* diagnostics must not affect index loading */ }
    };
    let data: IndexJson;
    let startedAt = process.hrtime.bigint();
    timing('index-file-read-parse', 'start', 0);
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as IndexJson;
      timing('index-file-read-parse', 'end', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
    } catch {
      timing('index-file-read-parse', 'error', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return false;
    }

    startedAt = process.hrtime.bigint();
    timing('index-reconstruction', 'start', 0);
    try {
      this.fromJSON(data);
      timing('index-reconstruction', 'end', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return true;
    } catch {
      timing('index-reconstruction', 'error', Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      return false;
    }
  }

  fromJSON(data: IndexJson): void {
    applyIndexJson(this, data);
  }

  toJSON(): IndexJson {
    return serializeIndex(this);
  }

  _insert(node: IndexNode): void {
    const k = keyOf(node.path);
    const parentPath = parentOf(node.path);
    const pk = keyOf(parentPath);
    if (!this.nodes.has(pk)) this.mkdirp(parentPath, true);
    this.nodes.set(k, node);
    this.children.get(pk)!.add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed(): void {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 500);
    this._scheduleNotify();
  }

  setOnChange(cb: (() => void) | null): void {
    this.onChange = cb;
  }

  emitChange(): void {
    if (this.onChange) this.onChange();
  }

  private _scheduleNotify(): void {
    if (this._notifyPending) return;
    this._notifyPending = true;
    queueMicrotask(() => {
      this._notifyPending = false;
      this.onChange?.();
    });
  }

  saveNow(): Promise<void> {
    clearTimeout(this._saveTimer);
    if (this._saveError) {
      const err = this._saveError;
      this._saveError = null;
      this._kickPump();
      const rejected = Promise.reject(err);
      rejected.catch(() => {});
      return rejected;
    }
    if (this._signature() === this._lastWrittenSig && !this._writePromise) return Promise.resolve();
    return this._kickPump();
  }

  flushSave(): Promise<void> {
    const run = this._flushSave();
    run.catch(() => {});
    return run;
  }

  private async _flushSave(): Promise<void> {
    if (this._writePromise) await this._writePromise;
    if (this._saveError) {
      const err = this._saveError;
      this._saveError = null;
      throw err;
    }
  }

  private _kickPump(): Promise<void> {
    if (this._writePromise) return this._writePromise;
    const pump = (async (): Promise<void> => {
      await Promise.resolve();
      try {
        for (;;) {
          const snapshot = this._payloadSnapshot();
          if (snapshot.sig === this._lastWrittenSig) break;
          await this._writePayload(snapshot.json);
          this._lastWrittenSig = snapshot.sig;
        }
        this._saveError = null;
      } catch (err) {
        this._saveError = err;
      } finally {
        this._writePromise = null;
      }
    })();
    this._writePromise = pump;
    return pump;
  }

  private async _writePayload(json: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, json, 'utf8');
    await fs.promises.rename(tmp, this.file);
  }

  // P1-1 (Watchtower): a assinatura cobre o payload inteiro (rev+meta+nodes),
  // nao so rev+meta. Mutacoes in-place de node.parts/size/mtime/wrappedKey sem
  // changed()/rev++ (migrate-ttl, rekey, vault import) mudam o payload e
  // precisam persistir; _payloadCache so e reusado com sig identico.
  private _signature(payload?: IndexJson): string {
    const doc = payload ?? this.toJSON();
    return JSON.stringify({ rev: doc.rev, meta: doc.meta, nodes: doc.nodes });
  }

  private _payloadSnapshot(): { sig: string; json: string } {
    const doc = this.toJSON();
    const sig = this._signature(doc);
    if (this._payloadCache && this._payloadCache.sig === sig) return this._payloadCache;
    const json = JSON.stringify(doc);
    this._payloadCache = { sig, json };
    return this._payloadCache;
  }

  get(p: unknown): IndexNode | null {
    return this.nodes.get(keyOf(p)) || null;
  }

  list(p: unknown): IndexNode[] {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter((n): n is IndexNode => Boolean(n));
  }

  mkdirp(p: unknown, silent?: boolean): IndexNode {
    const n = normalizePath(p);
    if (n === '/') return this.nodes.get('/')!;
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('Existe um arquivo com esse nome'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node: IndexNode = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    this._markChanged(silent);
    return node;
  }

  _markChanged(silent?: boolean): void {
    if (silent) { this.rev++; return; }
    this.changed();
  }

  mkdir(p: unknown): IndexNode {
    const n = normalizePath(p);
    if (this.get(n)) throw Object.assign(new Error('Já existe'), { code: 'EEXIST' });
    this._requireParentDir(n, 'Pasta pai não existe');
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  _requireParentDir(normalizedPath: string, message: string): IndexNode {
    return requireParentDir(this, normalizedPath, message);
  }

  putFile(p: unknown, { size, parts, mtime, fileId, wrappedKey }: {
    size?: number;
    parts?: IndexPart[];
    mtime?: number;
    fileId?: string;
    wrappedKey?: unknown;
  }): IndexPart[] {
    const n = normalizePath(p);
    this._requireParentDir(n, 'Pasta pai não existe');
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('É uma pasta'), { code: 'EISDIR' });
    const now = Date.now();
    const node: IndexNode = {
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

  _upsertFileNode(normalizedPath: string, existing: IndexNode | null, node: IndexNode): void {
    upsertFileNode(this, normalizedPath, existing, node);
  }

  remove(p: unknown): IndexPart[] {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Não pode apagar a raiz'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Não encontrado'), { code: 'ENOENT' });
    const removed: IndexPart[] = [];
    this._removeSubtree(k, removed);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  _removeSubtree(key: string, removed: IndexPart[]): void {
    removeSubtree(this, key, removed);
  }

  _collectSubtree(key: string, items: IndexNode[] = []): IndexNode[] {
    return collectSubtree(this, key, items);
  }

  move(from: unknown, to: unknown, overwrite?: boolean): IndexPart[] {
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

  _assertNotSelfDescendant(from: unknown, dst: string): void {
    assertNotSelfDescendant(from, dst);
  }

  _removeConflictIfAllowed(from: unknown, dst: string, overwrite?: boolean): IndexPart[] {
    const existing = this.get(dst);
    if (!existing || keyOf(dst) === keyOf(from)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  _relocateSubtree(from: unknown, srcPath: string, dst: string): void {
    relocateSubtree(this, from, srcPath, dst);
  }

  copy(from: unknown, to: unknown, overwrite?: boolean): IndexPart[] {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = normalizePath(to);
    const removed = this._removeTargetIfAllowed(dst, overwrite);
    const items = this._collectSubtree(keyOf(from));
    for (const nd of items) {
      const cloned = JSON.parse(JSON.stringify(nd)) as IndexNode;
      cloned.path = dst + nd.path.slice(src.path.length);
      this._insert(cloned);
    }
    this.changed();
    return removed;
  }

  _removeTargetIfAllowed(dst: string, overwrite?: boolean): IndexPart[] {
    if (!this.get(dst)) return [];
    if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
    return this.remove(dst);
  }

  usedTags(): Set<string> {
    const tags = new Set<string>();
    for (const node of this.nodes.values()) {
      if (node.type === 'file') collectPartTags(node.parts, tags);
    }
    return tags;
  }

  stats(): IndexStats {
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