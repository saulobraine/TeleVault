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

export function applyIndexJson(host: SerializationHost, data: IndexJson): void {
  host._reset();
  host.replaceAll(data.rev || 0, data.meta && typeof data.meta === 'object' ? data.meta : {});
  const sorted = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
  for (const node of sorted) {
    if (node.path !== '/') host._insert(node);
  }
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