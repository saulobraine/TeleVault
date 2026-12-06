'use strict';
// Relocates a folder's parts into its channel by forwarding Telegram messages.
import type { ChatRef, IndexNode, IndexPart } from '../index-store';
import type { PartRef } from './types';
import type { FolderChannelSync } from './folder-channel-sync';

export function groupPartsOutsideChannel(sync: FolderChannelSync, dirKey: string, ref: ChatRef): Map<string, PartRef[]> {
  const groups = new Map<string, PartRef[]>();
  const walk = (k: string): void => {
    for (const ck of sync.index.children.get(k) || []) {
      collectNodePartsForChannel(sync, sync.index.nodes.get(ck), ck, ref, groups, walk);
    }
  };
  walk(dirKey);
  return groups;
}

function collectNodePartsForChannel(
  sync: FolderChannelSync,
  node: IndexNode | undefined,
  key: string,
  ref: ChatRef,
  groups: Map<string, PartRef[]>,
  walk: (k: string) => void
): void {
  if (!node) return;
  if (node.type === 'dir') { walk(key); return; }
  (node.parts || []).forEach((pt, idx) => {
    if (pt.chat && pt.chat.type === 'channel' && String(pt.chat.id) === String(ref.id)) return;
    const originKey = pt.chat ? JSON.stringify(pt.chat) : 'tdc';
    let list = groups.get(originKey);
    if (!list) { list = []; groups.set(originKey, list); }
    list.push({ n: node, i: idx });
  });
}

export async function forwardGroups(sync: FolderChannelSync, groups: Map<string, PartRef[]>, ref: ChatRef): Promise<number> {
  let moved = 0;
  for (const [originKey, items] of groups) {
    moved += await forwardGroupBatches(sync, originKey, items, ref);
  }
  return moved;
}

async function forwardGroupBatches(sync: FolderChannelSync, originKey: string, items: PartRef[], ref: ChatRef): Promise<number> {
  const fromRef: ChatRef | null = originKey === 'tdc' ? null : JSON.parse(originKey) as ChatRef;
  let moved = 0;
  for (let i = 0; i < items.length; i += 100) {
    moved += await forwardBatch(sync, fromRef, items.slice(i, i + 100), ref);
  }
  return moved;
}

async function forwardBatch(sync: FolderChannelSync, fromRef: ChatRef | null, batch: PartRef[], ref: ChatRef): Promise<number> {
  let forwarded: Array<number | null>;
  try {
    forwarded = await sync.tg.forwardMessages(fromRef, batch.map((x) => (x.n.parts || [])[x.i].msgId), ref);
  } catch (err) {
    sync.log('Não consegui levar arquivos para o canal da pasta:', (err as { errorMessage?: string; message?: string }).errorMessage || (err as Error).message);
    return 0;
  }
  const oldParts: IndexPart[] = [];
  let moved = 0;
  batch.forEach((x, idx) => {
    const newId = forwarded[idx];
    if (!newId) return;
    const parts = x.n.parts || (x.n.parts = []);
    const old = parts[x.i];
    oldParts.push(old);
    parts[x.i] = { ...old, msgId: newId, chat: ref, dono: true };
    moved++;
  });
  sync.index.changed();
  await sync.engine.deleteOrphanFolders(oldParts);
  return moved;
}