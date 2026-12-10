'use strict';
// Reconciles folder channels with the Telegram channel list.
import { keyOf } from '../index-store';
import type { FolderChannelEntry } from '../index-store';
import { sanitizeFileName } from '../sync';
import type { FolderChannelSync } from './folder-channel-sync';

interface RemoteChannel {
  id: string;
  hash: string;
  title: string;
}

export async function discoverChannels(sync: FolderChannelSync): Promise<void> {
  if (!sync.enabled) return;
  const channels = await sync.tg.listOwnChannels();
  const syncChats = sync.index.liveMeta().sync?.chats || {};
  const seen = new Set<string>();
  for (const ch of channels) {
    seen.add(String(ch.id));
    reconcileRemoteChannel(sync, ch, syncChats);
  }
  await markDeletedRemoteChannels(sync, seen);
}

function reconcileRemoteChannel(
  sync: FolderChannelSync,
  ch: RemoteChannel,
  syncChats: Record<string, { on?: boolean }>
): void {
  const entry = sync.findByChannel(ch.id);
  if (entry) { updateExistingChannelTitle(sync, entry, ch); return; }
  if (syncChats['c' + ch.id] && syncChats['c' + ch.id].on) return;
  registerDiscoveredChannel(sync, ch);
}

function updateExistingChannelTitle(sync: FolderChannelSync, entry: FolderChannelEntry, ch: RemoteChannel): void {
  if (entry.off || ch.title === entry.title) return;
  const renamed = '/' + sanitizeFileName(ch.title, 'Canal');
  if (keyOf(renamed) !== keyOf(entry.path) && !sync.index.get(renamed) && sync.index.get(entry.path)) {
    sync.index.move(entry.path, renamed);
    delete sync.folderMap()[keyOf(entry.path)];
    sync.folderMap()[keyOf(renamed)] = entry;
    sync.log(`Canal renomeado no Telegram: pasta ${entry.path} agora é ${renamed}.`);
    entry.path = renamed;
  }
  entry.title = ch.title;
  entry.at = Date.now();
  sync.index.changed();
}

function registerDiscoveredChannel(sync: FolderChannelSync, ch: RemoteChannel): void {
  let p = '/' + sanitizeFileName(ch.title, 'Canal');
  const existing = sync.index.get(p);
  if (existing && existing.type !== 'dir') return;
  const occupied = sync.entryFor(p);
  if (occupied && !occupied.off) {
    p = p + ' (canal)';
    if (sync.index.get(p) || sync.entryFor(p)) return;
  }
  sync.index.mkdirp(p, true);
  sync.folderMap()[keyOf(p)] = {
    path: sync.index.get(p)!.path,
    title: ch.title,
    ref: { type: 'channel', id: String(ch.id), hash: String(ch.hash) },
    lastId: 0,
    at: Date.now(),
  };
  sync.index.changed();
  sync.log(`Canal privado "${ch.title}" encontrado: virou a pasta ${p} na unidade.`);
}

async function markDeletedRemoteChannels(sync: FolderChannelSync, seen: Set<string>): Promise<void> {
  for (const entry of Object.values(sync.folderMap())) {
    if (entry.off || seen.has(String(entry.ref.id))) continue;
    if (await sync.tg.channelExists(entry.ref)) continue;
    entry.off = true;
    entry.apagado = true;
    entry.at = Date.now();
    if (sync.index.get(entry.path)) sync.index.remove(entry.path);
    sync.index.changed();
    sync.log(`O canal "${entry.title}" foi apagado no Telegram: a pasta ${entry.path} saiu da unidade.`);
  }
}