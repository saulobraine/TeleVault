'use strict';
// JSON (de)serialization for the virtual drive index, including vault meta redaction.

import brand = require('../brand');
import type { VaultMeta } from '../crypto';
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

export function applyIndexJson(host: SerializationHost, data: IndexJson): void {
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
  normalizeMemo.clear();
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