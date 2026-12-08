'use strict';

import { createHash } from 'node:crypto';
import type { IndexNode, IndexPart } from './types';

function serializePart(part: IndexPart): unknown[] {
  const chat = part.chat
    ? [part.chat.type || '', part.chat.id ?? null, part.chat.hash ?? null]
    : null;
  return [chat, part.msgId, part.size ?? null, part.encSize ?? null, part.thumb ?? null, part.dono ?? null];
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
