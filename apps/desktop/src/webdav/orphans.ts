// Orphan part detection/deletion: drop Telegram messages no longer referenced by the index.
import { partTag as tagMsg } from '../index-store';
import type { IndexStore, IndexPart, ChatRef } from '../index-store';
import type { WebdavStorage, ErrorLike } from './types';

export function groupOrphanParts(index: IndexStore, parts: IndexPart[]): Map<string, Set<number>> {
  const used = index.usedTags();
  const groups = new Map<string, Set<number>>();
  for (const part of parts) {
    if (part.chat && !part.dono) continue;
    if (used.has(tagMsg(part))) continue;
    const key = part.chat ? JSON.stringify(part.chat) : '';
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(part.msgId);
  }
  return groups;
}

export async function deleteOrphanParts(
  storage: WebdavStorage,
  index: IndexStore,
  log: (...args: unknown[]) => void,
  parts: IndexPart[] | null | undefined,
): Promise<IndexPart[]> {
  if (!parts || !parts.length) return [];
  const groups = groupOrphanParts(index, parts);
  const failedTags = new Set<string>();
  for (const [key, ids] of groups) {
    try {
      await storage.deleteMessages([...ids], key ? (JSON.parse(key) as ChatRef) : null);
    } catch (e) {
      log('Não consegui apagar mensagens antigas', (e as ErrorLike).message);
      for (const part of parts) {
        const partKey = part.chat ? JSON.stringify(part.chat) : '';
        if (partKey === key && ids.has(part.msgId)) failedTags.add(tagMsg(part));
      }
    }
  }
  return parts.filter((part) => failedTags.has(tagMsg(part)));
}