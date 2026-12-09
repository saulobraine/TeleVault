'use strict';
// Virtual drive index: maps normalized folder/file paths to Telegram message parts.

import fs = require('fs');
import path = require('path');
import { randomUUID } from 'node:crypto';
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

/** Minimal fs surface load/saveNow need; inject an in-memory fake in tests. */
export interface IndexStoreFs {
  mkdirSync(dirPath: string, options?: { readonly recursive?: boolean }): void;
  readFileSync(filePath: string, encoding: 'utf8'): string;
  writeFileSync(filePath: string, data: string): void;
  writeFileExclusiveSync(filePath: string, data: string): void;
  renameSync(fromPath: string, toPath: string): void;
  unlinkSync(filePath: string): void;
}

export interface IndexStoreDeps {
  readonly fs?: IndexStoreFs;
  readonly lockTimeoutMs?: number;
  readonly lockRetryIntervalMs?: number;
  readonly lockStaleMs?: number;
  readonly now?: () => number;
  readonly waitForLockRetry?: (milliseconds: number) => void;
}

export class IndexLockBusyError extends Error {
  readonly code = 'index-lock-busy';
  constructor() {
    super('index-lock-busy');
    this.name = 'IndexLockBusyError';
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 100;
const DEFAULT_LOCK_RETRY_INTERVAL_MS = 25;
const DEFAULT_LOCK_STALE_MS = 30000;

const nodeIndexStoreFs: IndexStoreFs = {
  mkdirSync: (dirPath, options) => { fs.mkdirSync(dirPath, options); },
  readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding),
  writeFileSync: (filePath, data) => { fs.writeFileSync(filePath, data); },
  writeFileExclusiveSync: (filePath, data) => { fs.writeFileSync(filePath, data, { flag: 'wx' }); },
  renameSync: (fromPath, toPath) => { fs.renameSync(fromPath, toPath); },
  unlinkSync: (filePath) => { fs.unlinkSync(filePath); },
};

function sleepSync(milliseconds: number): void {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {}
}

function cloneIndexJson(value: IndexJson): IndexJson {
  return JSON.parse(JSON.stringify(value)) as IndexJson;
}

function nodeFingerprint(node: IndexNode): string {
  return JSON.stringify(node);
}

function mergeIndexMeta(baseJson: IndexJson, memoryJson: IndexJson, diskJson: IndexJson): IndexMeta {
  const mergedMeta: IndexMeta = { ...(diskJson.meta || {}) };
  const baseMeta = baseJson.meta || {};
  for (const [metaKey, metaValue] of Object.entries(memoryJson.meta || {})) {
    if (JSON.stringify(baseMeta[metaKey]) !== JSON.stringify(metaValue)) {
      mergedMeta[metaKey] = metaValue;
    }
  }
  return mergedMeta;
}

function mergeIndexJsons(baseJson: IndexJson, memoryJson: IndexJson, diskJson: IndexJson): IndexJson {
  const baseByPath = new Map((baseJson.nodes || []).map((node) => [keyOf(node.path), node]));
  const memoryByPath = new Map((memoryJson.nodes || []).map((node) => [keyOf(node.path), node]));
  const mergedByPath = new Map((diskJson.nodes || []).map((node) => [keyOf(node.path), node]));
  for (const [nodeKey, memoryNode] of memoryByPath) {
    const baseNode = baseByPath.get(nodeKey);
    if (!baseNode || nodeFingerprint(baseNode) !== nodeFingerprint(memoryNode)) {
      mergedByPath.set(nodeKey, memoryNode);
    }
  }
  for (const [nodeKey, baseNode] of baseByPath) {
    if (memoryByPath.has(nodeKey)) continue;
    const diskNode = mergedByPath.get(nodeKey);
    if (diskNode && nodeFingerprint(diskNode) === nodeFingerprint(baseNode)) mergedByPath.delete(nodeKey);
  }
  return {
    ...diskJson,
    rev: Math.max(memoryJson.rev || 0, diskJson.rev || 0),
    nodes: [...mergedByPath.values()],
    meta: mergeIndexMeta(baseJson, memoryJson, diskJson),
  };
}

export class IndexStore {
  file: string;
  nodes: Map<string, IndexNode>;
  children: Map<string, Set<string>>;
  rev: number;
  meta: IndexMeta;
  onChange: (() => void) | null;
  private readonly _fs: IndexStoreFs;
  private readonly _lockTimeoutMs: number;
  private readonly _lockRetryIntervalMs: number;
  private readonly _lockStaleMs: number;
  private readonly _now: () => number;
  private readonly _waitForLockRetry: (milliseconds: number) => void;
  private _baseJson: IndexJson = { nodes: [], meta: {} };
  private _saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(file: string, deps?: IndexStoreDeps) {
    this.file = file;
    this._fs = deps?.fs ?? nodeIndexStoreFs;
    this._lockTimeoutMs = deps?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this._lockRetryIntervalMs = deps?.lockRetryIntervalMs ?? DEFAULT_LOCK_RETRY_INTERVAL_MS;
    this._lockStaleMs = deps?.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this._now = deps?.now ?? Date.now;
    this._waitForLockRetry = deps?.waitForLockRetry ?? sleepSync;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.meta = {};
    this.onChange = null;
    this._saveTimer = undefined;
    this._reset();
  }

  _reset(): void {
    resetTree(this);
    this.meta = {};
  }

  load(onTiming?: (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number) => void): boolean {
    const timing = (stage: string, event: 'start' | 'end' | 'error', elapsedMs: number): void => {
      try { onTiming?.(stage, event, elapsedMs); } catch { /* diagnostics must not affect index loading */ }
    };
    let data: IndexJson;
    let startedAt = process.hrtime.bigint();
    timing('index-file-read-parse', 'start', 0);
    try {
      data = JSON.parse(this._fs.readFileSync(this.file, 'utf8')) as IndexJson;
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
    this._baseJson = cloneIndexJson(data);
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
    this._scheduleSave();
    if (this.onChange) this.onChange();
  }

  private _scheduleSave(): void {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try {
        this.saveNow();
      } catch (error) {
        if (error instanceof IndexLockBusyError) this._scheduleSave();
        else throw error;
      }
    }, 500);
  }

  saveNow(): void {
    clearTimeout(this._saveTimer);
    this._fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const lockHandle = this._acquireIndexLock();
    try {
      this._reloadAndMergeDiskState();
      const tmpFilePath = `${this.file}.tmp-${process.pid}-${randomUUID()}`;
      this._fs.writeFileSync(tmpFilePath, JSON.stringify(this.toJSON()));
      this._fs.renameSync(tmpFilePath, this.file);
      this._baseJson = cloneIndexJson(this.toJSON());
    } finally {
      this._releaseIndexLock(lockHandle);
    }
  }

  private _acquireIndexLock(): { lockPath: string; token: string } {
    const lockPath = `${this.file}.lock`;
    const deadline = this._now() + this._lockTimeoutMs;
    for (;;) {
      const token = `${process.pid}:${randomUUID()}:${this._now()}`;
      try {
        this._fs.writeFileExclusiveSync(lockPath, token);
        return { lockPath, token };
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
        if (this._takeOverStaleLock(lockPath)) continue;
        if (this._now() >= deadline) throw new IndexLockBusyError();
        this._waitForLockRetry(this._lockRetryIntervalMs);
      }
    }
  }

  private _takeOverStaleLock(lockPath: string): boolean {
    let holderToken: string;
    try {
      holderToken = this._fs.readFileSync(lockPath, 'utf8');
    } catch {
      return false;
    }
    const holderTimestamp = Number(holderToken.slice(holderToken.lastIndexOf(':') + 1));
    if (!Number.isFinite(holderTimestamp)) return false;
    if (this._now() - holderTimestamp <= this._lockStaleMs) return false;
    try {
      this._fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  private _releaseIndexLock(handle: { lockPath: string; token: string }): void {
    try {
      if (this._fs.readFileSync(handle.lockPath, 'utf8') === handle.token) {
        this._fs.unlinkSync(handle.lockPath);
      }
    } catch {
      // Lock already gone or taken over: releasing must never throw.
    }
  }

  private _reloadAndMergeDiskState(): void {
    let diskJson: IndexJson;
    try {
      diskJson = JSON.parse(this._fs.readFileSync(this.file, 'utf8')) as IndexJson;
    } catch {
      return;
    }
    this.fromJSON(mergeIndexJsons(this._baseJson, this.toJSON(), diskJson));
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