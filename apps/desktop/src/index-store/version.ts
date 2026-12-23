'use strict';

import { createHash } from 'node:crypto';
import type { IndexJson, IndexNode, IndexPart } from './types';

function serializePart(part: IndexPart): unknown[] {
  const chat = part.chat
    ? [part.chat.type || '', part.chat.id ?? null, part.chat.hash ?? null]
    : null;
  return [chat, part.msgId, part.size ?? null, part.encSize ?? null, part.thumb ?? null, part.dono ?? null];
}

function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${fields.join(',')}}`;
}

/**
 * Opaque fingerprint for a serialized index revision.
 * savedAt is intentionally excluded; node and metadata contents are included.
 */
export function indexDocumentFingerprint(document: IndexJson | null | undefined): string {
  const payload = document
    ? {
        app: document.app ?? null,
        version: document.version ?? null,
        rev: document.rev ?? 0,
        meta: document.meta ?? {},
        // The root directory is reconstructed by IndexStore.fromJSON(); its
        // synthetic timestamps are process-local and must not stale a review.
        nodes: [...(document.nodes || [])]
          .filter((node) => node.path !== '/')
          .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
      }
    : null;
  return `idx1:${createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex')}`;
}

/** Stable local-index compare token for a conditional file replacement; metadata only. */
export function indexNodeVersionToken(node: IndexNode | null | undefined): string | null {
  if (!node) return null;
  const payload = JSON.stringify([
    node.type,
    node.fileId ?? null,
    typeof node.size === 'number' ? node.size : null,
    typeof node.mtime === 'number' ? node.mtime : null,
    node.wrappedKey ?? null,
    (node.parts || []).map(serializePart),
  ]);
  return `tv1:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}
