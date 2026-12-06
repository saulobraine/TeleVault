'use strict';
// Channel management and peer resolution (drive channel + folder channels).
import { Api } from 'telegram';
import { TelegramStorage } from './storage';
import type { TgMessage, ExtractedMediaInfo, ChatRef } from './protocol';
import { bigIntOf, CHANNEL_MISSING_RE, FOLDER_CHANNEL_MARK } from './protocol';
import { extractMediaInfo } from './media-info';
import { ensureNoAutoDelete } from './channel-ttl';
import brand = require('../brand');

export { ensureNoAutoDelete } from './channel-ttl';
export type {
  TtlClient,
  TtlLogger,
  AutoDeleteWarning,
  EnsureNoAutoDeleteOptions,
  EnsureNoAutoDeleteResult,
} from './channel-ttl';

declare module './storage' {
  interface TelegramStorage {
    deleteMessages(ids: number[], ref?: ChatRef | null): Promise<void>;
    createChannel(title: string): Promise<{ type: string; id: string; hash: string }>;
    ensureChannelNoAutoDelete(ref: ChatRef): Promise<void>;
    renameChannel(ref: ChatRef, title: string): Promise<void>;
    forwardMessages(fromRef: ChatRef | null, ids: number[], toRef: ChatRef): Promise<Array<number | null>>;
    messagesExist(ref: ChatRef, ids: number[]): Promise<boolean[]>;
    channelExists(ref: ChatRef): Promise<boolean>;
    listOwnChannels(): Promise<Array<{ id: string; hash: string; title: string }>>;
    scanChannel(ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }>;
    _peerFor(ref: ChatRef | null | undefined): unknown;
  }
}

TelegramStorage.prototype.deleteMessages = async function (this: TelegramStorage, ids: number[], ref?: ChatRef | null): Promise<void> {
  const uniqueIds = [...new Set(ids)].filter((x) => Number.isInteger(x));
  if (ref && ref.type !== 'channel') return;
  const channel = ref ? new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) }) : this.peer;
  const prefix = ref ? `channel${ref.id}` : 'tdc';
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const slice = uniqueIds.slice(i, i + 100);
    await this.client.invoke(new Api.channels.DeleteMessages({ channel: channel!, id: slice }));
    slice.forEach((id) => this._msgCache.delete(`${prefix}:${id}`));
  }
};

TelegramStorage.prototype.createChannel = async function (this: TelegramStorage, title: string): Promise<{ type: string; id: string; hash: string }> {
  const res = await this.client.invoke(new Api.channels.CreateChannel({
    title: String(title).slice(0, 128),
    about: `${brand.folderChannelAbout} ${FOLDER_CHANNEL_MARK}`,
    broadcast: true,
  })) as { chats: unknown[] };
  const ch = res.chats.find((c) => c instanceof Api.Channel) as Api.Channel | undefined;
  const peer = new Api.InputPeerChannel({ channelId: ch!.id, accessHash: ch!.accessHash! });
  await ensureNoAutoDelete(this.client, peer, (...args) => this.log(...args), {
    isNew: true,
    onAutoDeleteWarning: this.onAutoDeleteWarning,
  });
  return { type: 'channel', id: ch!.id.toString(), hash: ch!.accessHash!.toString() };
};

TelegramStorage.prototype.ensureChannelNoAutoDelete = async function (this: TelegramStorage, ref: ChatRef): Promise<void> {
  if (ref.type !== 'channel') return;
  await ensureNoAutoDelete(this.client, this._peerFor(ref), (...args) => this.log(...args), {
    onAutoDeleteWarning: this.onAutoDeleteWarning,
  });
};

TelegramStorage.prototype.renameChannel = async function (this: TelegramStorage, ref: ChatRef, title: string): Promise<void> {
  await this.client.invoke(new Api.channels.EditTitle({
    channel: new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) }),
    title: String(title).slice(0, 128),
  }));
};

TelegramStorage.prototype.forwardMessages = async function (this: TelegramStorage, fromRef: ChatRef | null, ids: number[], toRef: ChatRef): Promise<Array<number | null>> {
  const res = await this.client.forwardMessages(this._peerFor(toRef), {
    messages: ids,
    fromPeer: fromRef ? this._peerFor(fromRef) : this.peer,
    dropAuthor: true,
    silent: true,
  });
  return ids.map((_, i) => (res[i] && res[i].id) || null);
};

TelegramStorage.prototype.messagesExist = async function (this: TelegramStorage, ref: ChatRef, ids: number[]): Promise<boolean[]> {
  const msgs = await this.client.getMessages(this._peerFor(ref), { ids });
  return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
};

TelegramStorage.prototype.channelExists = async function (this: TelegramStorage, ref: ChatRef): Promise<boolean> {
  try {
    const input = new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
    const res = await this.client.invoke(new Api.channels.GetChannels({ id: [input] })) as { chats?: unknown[] };
    const ch = res.chats && res.chats[0];
    return !!ch && !(ch instanceof Api.ChannelForbidden) && !(ch as { left?: boolean }).left;
  } catch (e) {
    const err = e as { errorMessage?: string };
    return !CHANNEL_MISSING_RE.test(err.errorMessage || '');
  }
};

TelegramStorage.prototype.listOwnChannels = async function (this: TelegramStorage): Promise<Array<{ id: string; hash: string; title: string }>> {
  const mainId = this.peer?.channelId ? this.peer.channelId.toString() : null;
  const list: Array<{ id: string; hash: string; title: string }> = [];
  for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
    const e = dialog.entity;
    if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
    if (e.id.toString() === mainId) continue;
    list.push({ id: e.id.toString(), hash: e.accessHash!.toString(), title: e.title || 'Canal' });
  }
  return list;
};

TelegramStorage.prototype.scanChannel = async function* (this: TelegramStorage, ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }> {
  for await (const msg of this.client.iterMessages(this._peerFor(ref), { minId: minId || 0, waitTime: 1 })) {
    if (!msg || !msg.media) continue;
    yield { msg, info: extractMediaInfo(msg) };
  }
};

TelegramStorage.prototype._peerFor = function (this: TelegramStorage, ref: ChatRef | null | undefined): unknown {
  if (!ref) return this.peer;
  if (ref.type === 'self') return new Api.InputPeerSelf();
  if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
  if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigIntOf(ref.id!) });
  if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
  throw new Error('Conversa desconhecida');
};