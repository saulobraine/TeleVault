'use strict';
// Verifies that indexed channel files still exist on Telegram.
import { keyOf } from '../index-store';
import type { ChatRef, FolderChannelEntry, IndexStore } from '../index-store';
import type { OwnedPart } from './types';
import type { FolderChannelSync } from './folder-channel-sync';

export async function verifyDeletedInChannel(sync: FolderChannelSync, entry: FolderChannelEntry): Promise<void> {
  const items = collectChannelOwnedParts(sync.index, keyOf(entry.path), entry.ref.id);
  const vanished = await findMissingRemotePaths(sync, entry.ref, items);
  for (const p of vanished) {
    if (!sync.index.get(p)) continue;
    const leftovers = sync.index.remove(p);
    await sync.engine.deleteOrphanFolders(leftovers.filter((pt) => !(pt.chat && String(pt.chat.id) === String(entry.ref.id))));
  }
  if (vanished.size) sync.log(`Canal "${entry.title}": ${vanished.size} arquivo(s) apagado(s) no Telegram saíram da pasta.`);
}

function collectChannelOwnedParts(index: IndexStore, dirKey: string, channelId: unknown): OwnedPart[] {
  const items: OwnedPart[] = [];
  const walk = (k: string): void => {
    for (const ck of index.children.get(k) || []) {
      const node = index.nodes.get(ck);
      if (!node) continue;
      if (node.type === 'dir') { walk(ck); continue; }
      for (const pt of node.parts || []) {
        if (pt.chat && String(pt.chat.id) === String(channelId)) items.push({ n: node, id: pt.msgId });
      }
    }
  };
  walk(dirKey);
  return items;
}

async function findMissingRemotePaths(sync: FolderChannelSync, ref: ChatRef, items: OwnedPart[]): Promise<Set<string>> {
  const missing = new Set<string>();
  for (let i = 0; i < items.length; i += 100) {
    const batch = items.slice(i, i + 100);
    const exists = await sync.tg.messagesExist(ref, batch.map((x) => x.id));
    batch.forEach((x, idx) => { if (!exists[idx]) missing.add(x.n.path); });
  }
  return missing;
}