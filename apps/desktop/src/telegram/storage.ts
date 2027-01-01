'use strict';
// Core TelegramStorage class: MTProto client lifecycle, login and channel discovery.
// Dialog/channel methods live on the class below; preview prewarm lives in its
// own coordinator module (prewarm.ts); reader, upload and index-backup still
// attach to the prototype from sibling modules.
import { TelegramClient, Api } from 'telegram';
import { computeCheck } from 'telegram/Password';
import { sendFileWithRandomId } from './send-media';
import { PreviewCache } from '../previews';
import brand = require('../brand');
import type { Tuning } from '../tuning';
import { DEFAULT_TUNING } from '../tuning';
import type { MediaDcConnectionPool } from './media-dc-pool';
import type { BotPool } from './bot-pool';
import type { BotSessionManager } from './bot-sessions';
import { PersistentDcSession, patchGramJsRequestState } from './session-store';
import { instrumentRpc, type RpcInstrumentable } from './rpc-logger';
import { extractMediaInfo } from './media-info';
import { PrewarmCoordinator } from './prewarm';
import type { IndexNode, IndexPart } from '../index-store';

export { PersistentDcSession, patchGramJsRequestState, instrumentRpc, type RpcInstrumentable };
import type {
  TgClient,
  TgMessage,
  TgUser,
  TelegramStorageOptions,
  SavedChannel,
  EnsuredChannel,
  AutoDeleteWarning,
  QrCancel,
  QrState,
  QrToken,
  PrewarmItem,
  ChatRef,
  DialogEntry,
  ExtractedMediaInfo,
} from './protocol';
import { bigIntOf, CHANNEL_TITLE, CHANNEL_MARK, CHANNEL_MISSING_RE, FOLDER_CHANNEL_MARK, SESSION_REVOKED_RE } from './protocol';
import { ensureNoAutoDelete } from './channel-ttl';
import { UploadPartCheckpointStore } from './upload-part-checkpoint';
import type { PartCheckpointKeyProvider } from './part-checkpoint-key';
import { UploadPublicationJournal } from './upload-publication-journal';

function mediaPresenceById(messages: readonly unknown[] | null | undefined): Map<string, boolean> {
  const present = new Map<string, boolean>();
  for (const message of messages || []) present.set(String((message as { id?: unknown })?.id), messageHasLiveMedia(message));
  return present;
}

function messageHasLiveMedia(message: unknown): boolean {
  const entry = message as { media?: unknown } | null | undefined;
  return Boolean(entry?.media) && !(message instanceof Api.MessageEmpty);
}

async function getProfilePhotoDataUrl(client: TgClient): Promise<string | null> {
  if (typeof client.downloadProfilePhoto !== 'function') return null;
  try {
    const photo = await client.downloadProfilePhoto('me', { isBig: false });
    if (!Buffer.isBuffer(photo)) return null;
    return `data:image/jpeg;base64,${photo.toString('base64')}`;
  } catch {
    return null;
  }
}

export class TelegramStorage {
  apiId: number;
  apiHash: string;
  log: (...args: unknown[]) => void;
  client: TgClient;
  peer: Api.InputPeerChannel | null;
  previews: PreviewCache | null;
  lastPingMs: number | null;
  _msgCache: Map<string, { msg: TgMessage; at: number }>;
  _login: { phone: string; hash: string } | null;
  _prewarm: PrewarmCoordinator;
  _peRegions: Map<string, Set<number>>;
  /** Dedicated upload transport (one sender + N lanes). Lazily created. */
  _mediaPool: MediaDcConnectionPool | null;
  /** Knobs de calibragem em vigor (ver src/tuning.ts). */
  tuning: Tuning;
  onAutoDeleteWarning?: (warning: AutoDeleteWarning) => void;
  _partCheckpointStore: UploadPartCheckpointStore | null;
  _partCheckpointKeyProvider: import('./part-checkpoint-key').PartCheckpointKeyProvider | null;
  _publicationJournal: UploadPublicationJournal | null;
  _botTokens?: string[];
  _bots?: Array<{ id: string; name: string; token: string; enabled?: boolean; disabledReason?: string; disabledAt?: number; disabledSource?: 'manual' | 'automatic' }>;
  onBotDisabled?: (botId: string, reason: string) => void;
  _botPool?: BotPool | null;
  _botSessionManager?: BotSessionManager | null;

  constructor({ apiId, apiHash, session, log, cacheDir, partCheckpointDir, partCheckpointKeyProvider, publicationJournalDir, onAutoDeleteWarning }: TelegramStorageOptions) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    const dcSession = new PersistentDcSession(session || '');
    const rawClient = new TelegramClient(dcSession, this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: brand.deviceModel,
      appVersion: brand.appVersion,
      systemVersion: 'Windows',
    });
    this.client = this._adaptClient(rawClient, dcSession);
    this.client.setLogLevel('error');
    this.peer = null;
    this._msgCache = new Map();
    this._login = null;
    this.previews = cacheDir ? new PreviewCache(cacheDir) : null;
    this._prewarm = new PrewarmCoordinator({
      hasPreviews: () => this.previews !== null,
      getTuning: () => this.tuning,
      msgCache: this._msgCache,
      peerFor: (ref) => this._peerFor(ref),
      getMessages: (peer, ids) => this.client.getMessages(peer as never, { ids }) as unknown as Promise<TgMessage[]>,
      downloadChunk: (part, offset, enc) => this._trecho(part, offset, {}, enc),
      recordPeRegion: (part, buf) => this._recordPeRegion(part, buf),
      previewKey: (part, enc) => this._previewKey(part, enc),
    });
    this._peRegions = new Map();
    this.lastPingMs = null;
    this._mediaPool = null;
    this.tuning = DEFAULT_TUNING;
    this.onAutoDeleteWarning = onAutoDeleteWarning;
    this._partCheckpointKeyProvider = null;
    this._partCheckpointStore = null;
    this.configurePartCheckpoint(partCheckpointDir ?? null, partCheckpointKeyProvider ?? null);
    this._publicationJournal = publicationJournalDir ? new UploadPublicationJournal(publicationJournalDir) : null;
    this._instrumentRpc();
  }

  getDcId(): number | null {
    return this.client?.session?.dcId || null;
  }

  /** Lists confirmed publication IDs for conservative WebDAV checkpoint reconciliation. */
  async listConfirmedPublications(): Promise<Array<{ operationId: string; msgId: number }>> {
    const records = await this._publicationJournal?.listConfirmed() ?? [];
    return records.flatMap((record) => record.msgId ? [{ operationId: record.operationId, msgId: record.msgId }] : []);
  }

  /** Reclaims abandoned atomic-write temp files without age-pruning recoverable records. */
  async cleanupPersistenceArtifacts(): Promise<{ publicationTemps: number; partCheckpointTemps: number }> {
    const [publicationTemps, partCheckpointTemps] = await Promise.all([
      this._publicationJournal?.cleanupStaleTemporaryFiles() ?? 0,
      this._partCheckpointStore?.cleanupStaleTemporaryFiles() ?? 0,
    ]);
    if (publicationTemps || partCheckpointTemps) {
      this.log(`[storage:cleanup] temporários órfãos removidos publication=${publicationTemps} parts=${partCheckpointTemps}`);
    }
    return { publicationTemps, partCheckpointTemps };
  }

  /** Selectively invalidates a cached DC authKey in the active PersistentDcSession. */
  invalidateDcSession(dcId: number): boolean {
    const sess = this.client?.session;
    return typeof sess?.invalidateDc === 'function' ? sess.invalidateDc(dcId) : false;
  }

  /** Configures accelerator bot tokens and resets the BotPool for rotation. */
  setBotTokens(tokens: readonly string[]): void {
    const clean: string[] = [];
    const seen = new Set<string>();
    for (const raw of tokens || []) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      clean.push(trimmed);
    }
    this._botTokens = clean;
    this._bots = clean.map((token, idx) => ({ id: `bot-${idx + 1}`, name: `Bot ${idx + 1}`, token }));
    this._botPool = null;
    void this._botSessionManager?.disposeAll();
  }

  /** Updates bot configuration without invalidating leases already held by transfers. */
  setBots(bots: readonly { id: string; name: string; token: string; enabled?: boolean; disabledReason?: string; disabledAt?: number; disabledSource?: 'manual' | 'automatic' }[]): void {
    const previous = new Map((this._bots ?? []).map((bot) => [bot.id, bot]));
    const clean = (bots || []).filter((b) => b && typeof b.token === 'string' && b.token.trim().length > 0);
    this._bots = clean.map((b, idx) => ({
      id: b.id || `bot-${idx + 1}`,
      name: b.name?.trim() || `Bot ${idx + 1}`,
      token: b.token.trim(),
      enabled: b.enabled !== false,
      ...(b.disabledReason ? { disabledReason: b.disabledReason } : {}),
      ...(b.disabledAt ? { disabledAt: b.disabledAt } : {}),
      ...(b.disabledSource ? { disabledSource: b.disabledSource } : {}),
    }));
    this._botTokens = this._bots.map((b) => b.token);
    this._botPool?.configureBots(this._bots);
    for (const bot of this._bots) {
      const old = previous.get(bot.id);
      if (bot.enabled !== false && old && (old.enabled === false || old.token !== bot.token)) {
        void this.validateBot(bot.id);
      }
    }
  }

  /**
   * Configures the authenticated intra-message part checkpoint (>= 10 MiB).
   * Directory and key provider always travel together: with either missing the
   * feature is disabled, never half-wired.
   */
  configurePartCheckpoint(dir: string | null, keyProvider: PartCheckpointKeyProvider | null): void {
    if (!dir || !keyProvider) {
      this._partCheckpointKeyProvider = null;
      this._partCheckpointStore = null;
      return;
    }
    this._partCheckpointKeyProvider = keyProvider;
    this._partCheckpointStore = new UploadPartCheckpointStore(dir, {
      keyProvider,
      log: (line) => this.log(line),
    });
  }

  /** Instrumenta `client.invoke` (ver {@link instrumentRpc}). */
  private _instrumentRpc(): void {
    const self = this;
    instrumentRpc(this.client, (line) => self.log(line));
  }

  private _adaptClient(raw: TelegramClient, session: PersistentDcSession): TgClient {
    const toTgMessage = (msg: Api.Message): TgMessage => {
      const record: Record<string, unknown> = Object.fromEntries(Object.entries(msg));
      return {
        ...record,
        id: Number(msg.id),
        date: msg.date,
        message: msg.message,
      };
    };

    return {
      session,
      setLogLevel: (level: string) => raw.setLogLevel(level as Parameters<TelegramClient['setLogLevel']>[0]),
      connect: async () => { await raw.connect(); },
      disconnect: () => raw.disconnect(),
      invoke: (req: unknown) => raw.invoke(req as Parameters<TelegramClient['invoke']>[0]),
      invokeWithSender: (req: unknown, sender: unknown) =>
        raw.invokeWithSender(
          req as Parameters<TelegramClient['invokeWithSender']>[0],
          sender as Parameters<TelegramClient['invokeWithSender']>[1],
        ),
      getMe: () => raw.getMe() as Promise<TgUser>,
      downloadProfilePhoto: (entity: string, options: { isBig: boolean }) =>
        raw.downloadProfilePhoto(entity, options) as Promise<Buffer | string | undefined>,
      checkAuthorization: () => raw.checkAuthorization(),
      sendCode: (api: { apiId: number; apiHash: string }, phone: string) => raw.sendCode(api, phone),
      uploadFile: (opts: Record<string, unknown>) => raw.uploadFile(opts as never),
      getResponseMessage: async (request: unknown, result: unknown, peer: unknown) =>
        toTgMessage(await raw._getResponseMessage(request as never, result as never, peer as never) as Api.Message),
      sendFile: async (peer: unknown, opts: Record<string, unknown>) => {
        const randomId = opts.randomId;
        if (typeof randomId === 'string') {
          const sendOptions = { ...opts };
          delete sendOptions.randomId;
          return toTgMessage(await sendFileWithRandomId(raw, peer, sendOptions, randomId));
        }
        return toTgMessage(await raw.sendFile(peer as never, opts as never));
      },
      getMessages: async (peer: unknown, opts: Record<string, unknown>) =>
        (await raw.getMessages(peer as never, opts as never)).map(toTgMessage),
      forwardMessages: async (peer: unknown, opts: Record<string, unknown>) =>
        (await raw.forwardMessages(peer as never, opts as never)).map(toTgMessage),
      downloadMedia: (msg: unknown, opts: Record<string, unknown>) =>
        raw.downloadMedia(msg as never, opts) as Promise<Buffer>,
      getSender: (dcId?: number) => raw.getSender(dcId as number) as Promise<TgClient['getSender'] extends (...a: never[]) => Promise<infer R> ? R : never>,
      iterDialogs: (opts?: Record<string, unknown>) => raw.iterDialogs(opts) as AsyncIterable<{ entity: unknown }>,
      iterMessages: (peer: unknown, opts?: Record<string, unknown>) =>
        raw.iterMessages(peer as never, opts) as AsyncIterable<TgMessage>,
      addEventHandler: (handler: (u: unknown) => void) => raw.addEventHandler(handler),
      removeEventHandler: (handler: (u: unknown) => void) =>
        raw.removeEventHandler(handler, undefined as never),
      _switchDC: async (dcId: number) => { await raw._switchDC(dcId); },
    };
  }

  async _measureRtt<T>(fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    const res = await fn();
    const dt = Date.now() - t0;
    if (Number.isFinite(dt) && dt >= 0) this.lastPingMs = Math.max(1, Math.round(dt));
    return res;
  }

  sessionString(): string {
    return this.client.session.save();
  }

  async connect(): Promise<void> {
    await this._measureRtt(() => this.client.connect());
  }

  async isSessionValid(): Promise<boolean> {
    try {
      await this._measureRtt(() => this.client.invoke(new Api.updates.GetState()));
      return true;
    } catch (e) {
      const err = e as { errorMessage?: string };
      if (SESSION_REVOKED_RE.test(err.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized(): Promise<boolean> {
    try {
      return await this.client.checkAuthorization();
    } catch {
      return false;
    }
  }

  async me(): Promise<{ id: string; name: string; username: string; phone: string; photoDataUrl: string | null }> {
    const u = await this._measureRtt(() => this.client.getMe());
    const photoDataUrl = await getProfilePhotoDataUrl(this.client);
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
      photoDataUrl,
    };
  }

  async sendCode(phone: string): Promise<{ viaApp: boolean }> {
    const res = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: res.phoneCodeHash };
    return { viaApp: res.isCodeViaApp };
  }

  async signIn(code: string | number): Promise<{ needPassword: boolean }> {
    if (!this._login) throw new Error('Peça o código primeiro');
    try {
      const res = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone,
        phoneCodeHash: this._login.hash,
        phoneCode: String(code).trim(),
      }));
      if (res instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('Esse número não tem conta no Telegram. Crie a conta no app do Telegram primeiro.');
      }
      return { needPassword: false };
    } catch (e) {
      const err = e as { errorMessage?: string };
      if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async _exportLoginToken(): Promise<unknown> {
    try {
      return await this.client.invoke(new Api.auth.ExportLoginToken({
        apiId: this.apiId,
        apiHash: this.apiHash,
        exceptIds: [],
      }));
    } catch (e) {
      const err = e as { errorMessage?: string };
      if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async _resolveLoginToken(res: unknown): Promise<{ done: boolean; needPassword?: boolean; token?: unknown }> {
    if (res && (res as { needPassword?: unknown }).needPassword) return { done: true, needPassword: true };
    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      await this.client._switchDC(res.dcId);
      res = await this.client.invoke(new Api.auth.ImportLoginToken({ token: res.token }));
    }
    if (res instanceof Api.auth.LoginTokenSuccess) return { done: true, needPassword: false };
    return { done: false, token: res };
  }

  async _waitForQrScan(tok: QrToken, cancel: QrCancel, state: QrState): Promise<void> {
    const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
    state.onQr(url, tok.expires * 1000);
    const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
    await new Promise<void>((resolve) => {
      state.wake = resolve;
      cancel.wake = resolve;
      setTimeout(resolve, ms);
    });
    state.wake = null;
  }

  async qrLogin(onQr: (url: string, expires: number) => void, cancel: QrCancel): Promise<{ needPassword: boolean }> {
    const state: QrState = { scanned: false, wake: null, onQr };
    const handler = (u: unknown): void => {
      if (!(u instanceof Api.UpdateLoginToken)) return;
      state.scanned = true;
      if (state.wake) state.wake();
    };
    this.client.addEventHandler(handler);
    try {
      return await this._runQrLoginLoop(cancel, state);
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async _runQrLoginLoop(cancel: QrCancel, state: QrState): Promise<{ needPassword: boolean }> {
    while (!cancel.cancelled) {
      const initial = await this._resolveLoginToken(await this._exportLoginToken());
      if (initial.done) return { needPassword: !!initial.needPassword };
      await this._waitForQrScan(initial.token as QrToken, cancel, state);
      if (!state.scanned) continue;
      state.scanned = false;
      const confirmed = await this._resolveLoginToken(await this._exportLoginToken());
      if (confirmed.done) return { needPassword: !!confirmed.needPassword };
    }
    throw Object.assign(new Error('Login por QR cancelado'), { cancelled: true });
  }

  async checkPassword(password: string): Promise<boolean> {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd as never, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout(): Promise<void> {
    try {
      await this.client.invoke(new Api.auth.LogOut());
    } catch {}
  }

  async _trySavedChannel(saved: SavedChannel | null | undefined): Promise<EnsuredChannel | null> {
    if (!saved || !saved.id || !saved.hash) return null;
    this.peer = new Api.InputPeerChannel({ channelId: bigIntOf(saved.id), accessHash: bigIntOf(saved.hash) });
    try {
      const input = new Api.InputChannel({ channelId: bigIntOf(saved.id), accessHash: bigIntOf(saved.hash) });
      await this.client.invoke(new Api.channels.GetChannels({ id: [input] }));
      return { id: String(saved.id), hash: String(saved.hash), title: saved.title || '', created: false };
    } catch (e) {
      this.log('Canal salvo inválido, procurando...', (e as Error).message);
      this.peer = null;
      return null;
    }
  }

  async _matchesDriveChannel(ent: unknown): Promise<boolean> {
    if (!(ent instanceof Api.Channel) || !ent.creator || ent.title !== CHANNEL_TITLE) return false;
    try {
      const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent })) as { fullChat: { about?: string } };
      return (full.fullChat.about || '').includes(CHANNEL_MARK);
    } catch {
      return false;
    }
  }

  async _findExistingDriveChannel(): Promise<EnsuredChannel | null> {
    for await (const dialog of this.client.iterDialogs({ limit: 500 })) {
      const ent = dialog.entity;
      if (!(await this._matchesDriveChannel(ent))) continue;
      const ch = ent as Api.Channel;
      this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash! });
      return { id: ch.id.toString(), hash: ch.accessHash!.toString(), title: ch.title, created: false };
    }
    return null;
  }

  async _createDriveChannel(): Promise<EnsuredChannel> {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `${brand.channelAbout} ${CHANNEL_MARK}`,
      broadcast: true,
    })) as { chats: unknown[] };
    const ch = res.chats.find((c) => c instanceof Api.Channel) as Api.Channel | undefined;
    this.peer = new Api.InputPeerChannel({ channelId: ch!.id, accessHash: ch!.accessHash! });
    return { id: ch!.id.toString(), hash: ch!.accessHash!.toString(), title: ch!.title, created: true };
  }

  async ensureChannel(saved: SavedChannel | null | undefined): Promise<EnsuredChannel> {
    const restored = await this._trySavedChannel(saved);
    const ensured = restored ?? (await this._findExistingDriveChannel()) ?? (await this._createDriveChannel());
    if (this.peer) {
      await ensureNoAutoDelete(this.client, this.peer, (...args) => this.log(...args), {
        isNew: ensured.created,
        onAutoDeleteWarning: this.onAutoDeleteWarning,
      });
    }
    return ensured;
  }

  _collectPrewarmTargets(file: IndexNode): Array<{ part: IndexPart; o: number; enc: boolean }> {
    return this._prewarm.collectTargets(file);
  }

  prewarm(files: IndexNode[]): void {
    this._prewarm.prewarm(files);
  }

  async _warmMessageCache(parts: IndexPart[]): Promise<void> {
    return this._prewarm.warmMessageCache(parts);
  }

  async _fetchMessageBatch(ref: ChatRef | null, ids: number[]): Promise<void> {
    return this._prewarm.fetchMessageBatch(ref, ids);
  }

  async _processPrewarmItem(item: PrewarmItem): Promise<void> {
    return this._prewarm.processItem(item);
  }

  _drainPrewarmQueue(): void {
    this._prewarm.drainQueue();
  }

  async disconnect(): Promise<void> {
    await this._botSessionManager?.disposeAll().catch(() => {});
    try { await this.client.disconnect(); } catch {}
  }

async deleteMessages(ids: number[], ref?: ChatRef | null): Promise<void> {
  const uniqueIds = [...new Set(ids)].filter((x) => Number.isInteger(x));
  if (!uniqueIds.length) return;
  if (ref && ref.type !== 'channel') return;
  const channel = ref ? new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) }) : this.peer;
  const prefix = ref ? `channel${ref.id}` : 'tdc';
  const sample = uniqueIds.slice(0, 10).join(',');
  const refLabel = ref ? `${ref.type}:${ref.id ?? ''}` : 'primary';
  this.log(`[telegram] deleteMessages count=${uniqueIds.length} sample=[${sample}${uniqueIds.length > 10 ? ',...' : ''}] ref=${refLabel}`);
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const slice = uniqueIds.slice(i, i + 100);
    await this.client.invoke(new Api.channels.DeleteMessages({ channel: channel!, id: slice }));
    slice.forEach((id) => this._msgCache.delete(`${prefix}:${id}`));
  }
}

async createChannel(title: string): Promise<{ type: string; id: string; hash: string }> {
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
}

async ensureChannelNoAutoDelete(ref: ChatRef): Promise<void> {
  if (ref.type !== 'channel') return;
  await ensureNoAutoDelete(this.client, this._peerFor(ref), (...args) => this.log(...args), {
    onAutoDeleteWarning: this.onAutoDeleteWarning,
  });
}

async renameChannel(ref: ChatRef, title: string): Promise<void> {
  await this.client.invoke(new Api.channels.EditTitle({
    channel: new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) }),
    title: String(title).slice(0, 128),
  }));
}

async forwardMessages(fromRef: ChatRef | null, ids: number[], toRef: ChatRef): Promise<Array<number | null>> {
  const res = await this.client.forwardMessages(this._peerFor(toRef), {
    messages: ids,
    fromPeer: fromRef ? this._peerFor(fromRef) : this.peer,
    dropAuthor: true,
    silent: true,
  });
  return ids.map((_, i) => (res[i] && res[i].id) || null);
}

// A3: the response is keyed by message id, never by array position. A
// reordered or truncated answer used to flip live files to "deleted", and the
// next folder sweep deleted the real Telegram messages.
async messagesExist(ref: ChatRef, ids: number[]): Promise<boolean[]> {
  const messages = await this.client.getMessages(this._peerFor(ref), { ids });
  const existsById = mediaPresenceById(messages);
  // An id absent from the answer is unknown, not deleted: false negatives
  // (a truly deleted message read as alive) cost nothing; a false positive
  // here wipes a user file.
  return ids.map((id) => existsById.get(String(id)) !== false);
}

async channelExists(ref: ChatRef): Promise<boolean> {
  try {
    const input = new Api.InputChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
    const res = await this.client.invoke(new Api.channels.GetChannels({ id: [input] })) as { chats?: unknown[] };
    const ch = res.chats && res.chats[0];
    return !!ch && !(ch instanceof Api.ChannelForbidden) && !(ch as { left?: boolean }).left;
  } catch (e) {
    const err = e as { errorMessage?: string };
    return !CHANNEL_MISSING_RE.test(err.errorMessage || '');
  }
}

async listOwnChannels(): Promise<Array<{ id: string; hash: string; title: string }>> {
  const mainId = this.peer?.channelId ? this.peer.channelId.toString() : null;
  const list: Array<{ id: string; hash: string; title: string }> = [];
  for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
    const e = dialog.entity;
    if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
    if (e.id.toString() === mainId) continue;
    list.push({ id: e.id.toString(), hash: e.accessHash!.toString(), title: e.title || 'Canal' });
  }
  return list;
}

async *scanChannel(ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }> {
  for await (const msg of this.client.iterMessages(this._peerFor(ref), { minId: minId || 0, waitTime: 1 })) {
    if (!msg || !msg.media) continue;
    yield { msg, info: extractMediaInfo(msg) };
  }
}

_peerFor(ref: ChatRef | null | undefined): unknown {
  if (!ref) return this.peer;
  if (ref.type === 'self') return new Api.InputPeerSelf();
  if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
  if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigIntOf(ref.id!) });
  if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigIntOf(ref.id!), accessHash: bigIntOf(ref.hash || 0) });
  throw new Error('Conversa desconhecida');
}

_formatDialogEntry(entity: unknown, mainChannelId: string | null): DialogEntry | null {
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
}

async listDialogs(): Promise<DialogEntry[]> {
  const mainChannelId = this.peer?.channelId ? this.peer.channelId.toString() : null;
  const list: DialogEntry[] = [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: { type: 'self' }, criador: true }];
  for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
    const entry = this._formatDialogEntry(dialog.entity, mainChannelId);
    if (entry) list.push(entry);
  }
  return list;
}

async *scanMedia(ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }> {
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
}
}