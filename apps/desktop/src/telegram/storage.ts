'use strict';
// Core TelegramStorage class: MTProto client lifecycle, login and channel discovery.
// Feature areas are attached to the prototype from sibling modules in this folder.
import { TelegramClient, Api } from 'telegram';
import { computeCheck } from 'telegram/Password';
import { PreviewCache } from '../previews';
import brand = require('../brand');
import type { Tuning } from '../tuning';
import { DEFAULT_TUNING } from '../tuning';
import type { MediaDcConnectionPool } from './media-dc-pool';
import type { BotPool } from './bot-pool';
import type { BotSessionManager } from './bot-sessions';
import { PersistentDcSession, patchGramJsRequestState } from './session-store';
import { instrumentRpc, type RpcInstrumentable } from './rpc-logger';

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
} from './protocol';
import { bigIntOf, CHANNEL_TITLE, CHANNEL_MARK, SESSION_REVOKED_RE } from './protocol';
import { ensureNoAutoDelete } from './channel-ttl';
import { UploadPartCheckpointStore } from './upload-part-checkpoint';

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
  _prewarmQueue: PrewarmItem[];
  _queuedPreviewKeys: Set<string>;
  _prewarmActive: number;
  _peRegions: Map<string, Set<number>>;
  /** Dedicated upload transport (one sender + N lanes). Lazily created. */
  _mediaPool: MediaDcConnectionPool | null;
  /** Knobs de calibragem em vigor (ver src/tuning.ts). */
  tuning: Tuning;
  onAutoDeleteWarning?: (warning: AutoDeleteWarning) => void;
  _partCheckpointStore: UploadPartCheckpointStore | null;
  _botTokens?: string[];
  _bots?: Array<{ id: string; name: string; token: string }>;
  _botPool?: BotPool | null;
  _botSessionManager?: BotSessionManager | null;

  constructor({ apiId, apiHash, session, log, cacheDir, partCheckpointDir, onAutoDeleteWarning }: TelegramStorageOptions) {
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
    this._prewarmQueue = [];
    this._queuedPreviewKeys = new Set();
    this._prewarmActive = 0;
    this._peRegions = new Map();
    this.lastPingMs = null;
    this._mediaPool = null;
    this.tuning = DEFAULT_TUNING;
    this.onAutoDeleteWarning = onAutoDeleteWarning;
    this._partCheckpointStore = partCheckpointDir ? new UploadPartCheckpointStore(partCheckpointDir) : null;
    this._instrumentRpc();
  }

  getDcId(): number | null {
    return this.client?.session?.dcId || null;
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

  /** Configures structured accelerator bots (id, name, token) and resets the BotPool. */
  setBots(bots: readonly { id: string; name: string; token: string }[]): void {
    const clean = (bots || []).filter((b) => b && typeof b.token === 'string' && b.token.trim().length > 0);
    this._bots = clean.map((b, idx) => ({
      id: b.id || `bot-${idx + 1}`,
      name: b.name?.trim() || `Bot ${idx + 1}`,
      token: b.token.trim(),
    }));
    this._botTokens = this._bots.map((b) => b.token);
    this._botPool = null;
    void this._botSessionManager?.disposeAll();
  }

  /** Configures the directory for intra-message upload part checkpoints (>= 10 MiB). */
  setPartCheckpointDir(dir: string | null): void {
    this._partCheckpointStore = dir ? new UploadPartCheckpointStore(dir) : null;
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
      sendFile: async (peer: unknown, opts: Record<string, unknown>) =>
        toTgMessage(await raw.sendFile(peer as never, opts as never)),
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

  async disconnect(): Promise<void> {
    await this._botSessionManager?.disposeAll().catch(() => {});
    try { await this.client.disconnect(); } catch {}
  }
}