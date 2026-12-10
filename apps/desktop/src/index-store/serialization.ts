'use strict';
// JSON (de)serialization for the virtual drive index, including vault meta redaction.

import brand = require('../brand');
import type { VaultMeta } from '../crypto';
import { keyOf, parentOf } from './paths';
import type { IndexJson, IndexMeta, IndexNode } from './types';

/** Index state required to load/serialize an index document. */
export interface SerializationHost {
  _reset(): void;
  _insert(node: IndexNode): void;
  allNodes(): IndexNode[];
  revision(): number;
  metaSnapshot(): IndexMeta;
  replaceAll(rev: number, meta: IndexMeta): void;
}

// P1-3 perf (Boreal): host._insert re-normalizes parent paths per node, so
// loading a deep chain costs O(n*depth) (deep500 measured 4311ms pre-memo;
// deep1000 33.7s). Memoizing normalizePath/keyOf/parentOf per distinct path
// string makes applyIndexJson O(n): ancestors repeat across siblings, and
// _insert's mkdirp recursion then hits already-memoized keys. Equivalence:
// normalizePath is pure/deterministic per input string, so the memo never
// changes results — it only skips recomputing the same split/join.
const normalizeMemo = new Map<string, string>();

function memoNormalize(raw: string): string {
  const hit = normalizeMemo.get(raw);
  if (hit !== undefined) return hit;
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  const normalized = '/' + parts.join('/');
  if (normalizeMemo.size < 100_000) normalizeMemo.set(raw, normalized);
  return normalized;
}

function memoKeyOf(p: unknown): string {
  return memoNormalize(String(p || '/').replace(/\\/g, '/')).toLowerCase();
}

function memoParentOf(p: unknown): string {
  const n = memoNormalize(String(p || '/').replace(/\\/g, '/'));
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
}

/**
 * Validates an untrusted index document before any state is touched.
 * Documents arrive from local disk, remote Telegram payloads and vault
 * import: a node without path/type would alias the root, a file used as a
 * parent crashes _insert mid-load, and non-array parts explode far from
 * the read. Rejection is fail-closed: the caller keeps its current index.
 */
function validateIndexDocument(data: IndexJson): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid-index-document');
  if (data.nodes !== undefined && !Array.isArray(data.nodes)) throw new Error('invalid-index-document');
  const nodes = data.nodes || [];
  const fileKeys = new Set<string>();
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('invalid-index-document');
    if (typeof node.path !== 'string' || !node.path.trim()) throw new Error('invalid-index-document');
    if (node.path === '/') continue;
    if (node.type !== 'file' && node.type !== 'dir') throw new Error('invalid-index-document');
    if (node.parts !== undefined && node.parts !== null && !Array.isArray(node.parts)) throw new Error('invalid-index-document');
    if (node.type === 'file') fileKeys.add(keyOf(node.path));
  }
  // Ancestor check in O(n): shortest paths first, memoizing proven-clean
  // ancestor keys, so a deep chain costs one walk total (unmemoized O(n^2)).
  const cleanKeys = new Set<string>(['/']);
  const byDepth = nodes.slice().sort((a, b) => a.path.length - b.path.length);
  for (const node of byDepth) {
    if (node.path === '/') continue;
    const climbed: string[] = [];
    let parentKey = keyOf(parentOf(node.path));
    while (!cleanKeys.has(parentKey)) {
      if (fileKeys.has(parentKey)) throw new Error('invalid-index-document');
      climbed.push(parentKey);
      parentKey = keyOf(parentOf(parentKey));
    }
    for (const key of climbed) cleanKeys.add(key);
  }
}

export function applyIndexJson(host: SerializationHost, data: IndexJson): void {
  // P2 (Watchtower): the memo is module-level and capped — a throw midway
  // (validation or _insert) must not leave it dirty until the next load.
  try {
    validateIndexDocument(data);
    host._reset();
    host.replaceAll(data.rev || 0, data.meta && typeof data.meta === 'object' ? data.meta : {});
    const sorted = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    // Prime the memo with every node/ancestor key once (O(total path bytes)),
    // then _insert's repeated parentOf/keyOf calls are Map hits.
    for (const node of sorted) {
      memoKeyOf(node.path);
      memoParentOf(memoParentOf(node.path));
    }
    for (const node of sorted) {
      if (node.path !== '/') host._insert(node);
    }
  } finally {
    normalizeMemo.clear();
  }
}

/** Test-visible memo size (must be 0 between loads). */
export function _indexPathMemoSizeForTest(): number {
  return normalizeMemo.size;
}

export function serializeIndex(host: SerializationHost): IndexJson {
  const meta: IndexMeta = host.metaSnapshot();
  if (meta.vault && typeof meta.vault === 'object') {
    const safeVault: VaultMeta = { ...meta.vault };
    delete (safeVault as { masterKey?: unknown }).masterKey;
    meta.vault = safeVault;
  }
  return { app: brand.appSlug, version: 1, rev: host.revision(), savedAt: Date.now(), nodes: host.allNodes(), meta };
}