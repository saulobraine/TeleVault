'use strict';
// Dialog listing and media scanning.
import { Api } from 'telegram';
import { TelegramStorage } from './storage';
import type { DialogEntry, TgMessage, ExtractedMediaInfo, ChatRef } from './protocol';
import { extractMediaInfo } from './media-info';

declare module './storage' {
  interface TelegramStorage {
    _formatDialogEntry(entity: unknown, mainChannelId: string | null): DialogEntry | null;
    listDialogs(): Promise<DialogEntry[]>;
    scanMedia(ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }>;
  }
}

TelegramStorage.prototype._formatDialogEntry = function (this: TelegramStorage, entity: unknown, mainChannelId: string | null): DialogEntry | null {
  if (entity instanceof Api.Channel) {
    if (entity.left || entity.id.toString() === mainChannelId) return null;
    return {
      key: 'c' + String(entity.id),
      title: entity.title || 'Sem nome',
      kind: entity.megagroup ? 'grupo' : 'canal',
      ref: { type: 'channel', id: entity.id.toString(), hash: entity.accessHash!.toString() },
      criador: !!entity.creator,
      admin: !!entity.adminRights,
      privado: !entity.username,
    };
  }
  if (!(entity instanceof Api.Chat) || entity.deactivated || entity.left || entity.migratedTo) return null;
  return {
    key: 'g' + String(entity.id),
    title: entity.title || 'Sem nome',
    kind: 'grupo',
    ref: { type: 'chat', id: entity.id.toString() },
    criador: !!entity.creator,
    admin: !!entity.adminRights,
    privado: true,
  };
};

TelegramStorage.prototype.listDialogs = async function (this: TelegramStorage): Promise<DialogEntry[]> {
  const mainChannelId = this.peer?.channelId ? this.peer.channelId.toString() : null;
  const list: DialogEntry[] = [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: { type: 'self' }, criador: true }];
  for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
    const entry = this._formatDialogEntry(dialog.entity, mainChannelId);
    if (entry) list.push(entry);
  }
  return list;
};

TelegramStorage.prototype.scanMedia = async function* (this: TelegramStorage, ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }> {
  const peer = ref.type === 'self' ? 'me' : this._peerFor(ref);
  const seen = new Set<number>();
  const filters = [
    new Api.InputMessagesFilterPhotoVideo(),
    new Api.InputMessagesFilterDocument(),
    new Api.InputMessagesFilterMusic(),
  ];
  for (const filter of filters) {
    for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
      if (!msg || seen.has(msg.id)) continue;
      seen.add(msg.id);
      yield { msg, info: extractMediaInfo(msg) };
    }
  }
};