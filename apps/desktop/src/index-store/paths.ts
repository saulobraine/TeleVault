'use strict';
// Path normalization and lookup helpers for the virtual drive index.

import type { IndexPart } from './types';

export function normalizePath(p: unknown): string {
  const raw = String(p || '/').replace(/\\/g, '/');
  // Fast path: already normalized (single leading '/', no '//', no '.'/'..'
  // segments, no trailing '/'). Bulk paths (deep-chain _insert) pay this
  // check once per node instead of split+join over every segment — the
  // split/join walk was the O(depth^2) dominant phase on 20k chains.
  // ponytail: equivalence — the walk below is untouched for every input
  // this predicate rejects; inputs it accepts round-trip identically.
  if (raw[0] === '/' && !raw.includes('//') && !raw.endsWith('/') && !raw.includes('/./') && !raw.includes('/../') && !raw.endsWith('/.') && !raw.endsWith('/..')) {
    return raw;
  }
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

export const keyOf = (p: unknown): string => normalizePath(p).toLowerCase();

export const parentOf = (p: unknown): string => {
  const n = normalizePath(p);
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
};

export const baseOf = (p: unknown): string => {
  const n = normalizePath(p);
  return n.slice(n.lastIndexOf('/') + 1);
};

export function partTag(part: IndexPart): string {
  if (!part.chat) return `tdc:${part.msgId}`;
  const prefixMap: Record<string, string> = { self: 'self', channel: 'c', chat: 'g' };
  const kind = prefixMap[part.chat.type] || 'u';
  const scope = part.chat.type === 'self' ? 'self' : `${kind}${part.chat.id}`;
  return `${scope}:${part.msgId}`;
}