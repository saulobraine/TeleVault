'use strict';
// Imports media discovered inside folder channels into the local index.
import { parentOf } from '../index-store';
import type { IndexPart, FolderChannelEntry } from '../index-store';
import type { TgMessage, ExtractedMediaInfo } from '../telegram';
import { partTagKey } from './constants';
import { resolveChannelMessageDest, uniqueDestPath } from './paths';
import type { ChannelScanState } from './types';
import type { FolderChannelSync } from './folder-channel-sync';

export function collectKnownPartTags(sync: FolderChannelSync): Set<string> {
  const known = new Set<string>();
  for (const node of sync.index.nodes.values()) {
    if (node.type !== 'file') continue;
    for (const pt of node.parts || []) known.add(partTagKey(pt));
  }
  return known;
}

export async function importSingleChannel(sync: FolderChannelSync, entry: FolderChannelEntry, known: Set<string>): Promise<number> {
  if (!sync.index.get(entry.path)) sync.index.mkdirp(entry.path, true);
  const ck = 'c' + entry.ref.id;
  const state: ChannelScanState = { maxId: entry.lastId || 0, count: 0, minDeferred: Infinity };
  for await (const item of sync.tg.scanChannel(entry.ref, entry.lastId || 0)) {
    processScannedChannelMessage(sync, entry, ck, item, known, state);
  }
  const nextLastId = state.minDeferred !== Infinity
    ? Math.max(entry.lastId || 0, Math.min(state.maxId, state.minDeferred - 1))
    : state.maxId;
  if (nextLastId !== entry.lastId) {
    entry.lastId = nextLastId;
    sync.index.changed();
  }
  if (state.count) sync.log(`Canal "${entry.title}": ${state.count} arquivo(s) novo(s) na pasta ${entry.path}.`);
  return state.count;
}

function processScannedChannelMessage(
  sync: FolderChannelSync,
  entry: FolderChannelEntry,
  ck: string,
  { msg, info }: { msg: TgMessage; info: ExtractedMediaInfo | null },
  known: Set<string>,
  state: ChannelScanState
): void {
  state.maxId = Math.max(state.maxId, msg.id);
  if (!info || known.has(`${ck}:${msg.id}`)) return;
  const dest = resolveChannelMessageDest(entry, msg, info, state);
  if (!dest) return;
  const dir = parentOf(dest);
  const dirNode = sync.index.get(dir);
  if (dirNode && dirNode.type !== 'dir') return;
  sync.index.mkdirp(dir, true);
  const finalPath = uniqueDestPath(sync.index, dest);
  const part: IndexPart = { msgId: msg.id, size: info.size, chat: entry.ref, dono: true };
  if (info.thumb) part.thumb = info.thumb;
  sync.index.putFile(finalPath, { size: info.size, parts: [part], mtime: (msg.date || 0) * 1000 || Date.now() });
  known.add(`${ck}:${msg.id}`);
  state.count++;
}