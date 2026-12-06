'use strict';
// Core TelegramStorage class: MTProto client lifecycle, login and channel discovery.
// Feature areas are attached to the prototype from sibling modules in this folder.
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { computeCheck } from 'telegram/Password';
import { RequestState } from 'telegram/network/RequestState';
import { PreviewCache } from '../previews';
import brand = require('../brand');
import type { Tuning } from '../tuning';
import { DEFAULT_TUNING } from '../tuning';
import type { MediaDcConnectionPool } from './media-dc-pool';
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

interface PatchedRequestPromise extends Promise<unknown> {
  reject?: (reason?: unknown) => void;
}

interface RequestStateInstance {
  promise?: PatchedRequestPromise;
  reject?: (reason?: unknown) => void;
}

interface RequestStatePrototype {
  resetPromise: (this: RequestStateInstance) => void;
  __tvRejectPatched?: boolean;
}

/**
 * Blindagem contra bug do GramJS (`MessagePacker.js` chama `state.promise.reject(...)`,
 * mas `reject` fica em `state.reject`), que derruba `MTProtoSender._sendLoop` com
 * `TypeError: state.promise.reject is not a function` em payloads acima de MAXIMUM_SIZE.
 */
export function patchGramJsRequestState(): void {
  const proto = RequestState.prototype as unknown as RequestStatePrototype;
  if (!proto || proto.__tvRejectPatched || typeof proto.resetPromise !== 'function') return;
  const origReset = proto.resetPromise;
  proto.resetPromise = function (this: RequestStateInstance): void {
    origReset.call(this);
    if (this.promise && typeof this.reject === 'function' && typeof this.promise.reject !== 'function') {
      this.promise.reject = this.reject;
    }
  };
  proto.__tvRejectPatched = true;
}

patchGramJsRequestState();

/** RPCs internos de altíssima frequência (keepalive) que só poluem o log. */
const RPC_LOG_SKIP = new Set<string>(['Ping', 'PingDelayDisconnect', 'updates.GetState', 'help.GetConfig']);

function rpcMethodName(request: unknown): string {
  if (request && typeof request === 'object') {
    const r = request as { className?: unknown; constructor?: { name?: string } };
    if (typeof r.className === 'string' && r.className) return r.className;
    if (r.constructor && typeof r.constructor.name === 'string' && r.constructor.name) return r.constructor.name;
  }
  return 'RPC';
}

function rpcRequestDetail(request: unknown): string {
  if (!request || typeof request !== 'object') return '';
  const r = request as Record<string, unknown>;
  const out: string[] = [];
  if (typeof r.filePart === 'number') out.push(`parte=${r.filePart}${typeof r.fileTotalParts === 'number' ? `/${r.fileTotalParts}` : ''}`);
  if (typeof r.offset === 'number' && typeof r.limit === 'number') out.push(`range=${r.offset}+${r.limit}`);
  const bytes = r.bytes as { length?: unknown } | undefined;
  if (bytes && typeof bytes.length === 'number') out.push(`${bytes.length}B`);
  if (typeof r.limit === 'number' && typeof r.offset !== 'number') out.push(`limit=${r.limit}`);
  if (typeof r.id === 'number') out.push(`msg=${r.id}`);
  const peers = r.peers ?? r.chats;
  if (Array.isArray(peers)) out.push(`peers=${peers.length}`);
  return out.length ? ` [${out.join(' ')}]` : '';
}

function rpcResultDetail(result: unknown): string {
  if (result === null || result === undefined) return ' =null';
  if (typeof result === 'boolean') return ` =${result}`;
  if (typeof result === 'number') return ` =${result}`;
  if (typeof result === 'string') return ` =${result.length}B`;
  if (Array.isArray(result)) return ` =[${result.length}]`;
  if (typeof result === 'object') {
    const o = result as Record<string, unknown>;
    const out: string[] = [];
    if (typeof o.id === 'number') out.push(`id=${o.id}`);
    if (Array.isArray(o.messages)) out.push(`msgs=${o.messages.length}`);
    if (Array.isArray(o.updates)) out.push(`upd=${o.updates.length}`);
    if (Array.isArray(o.chats)) out.push(`chats=${o.chats.length}`);
    const bytes = o.bytes as { length?: unknown } | undefined;
    if (bytes && typeof bytes.length === 'number') out.push(`${bytes.length}B`);
    return out.length ? ` [${out.join(' ')}]` : '';
  }
  return '';
}

/** Superfície mínima do cliente MTProto que precisamos instrumentar. */
export interface RpcInstrumentable {
  invoke?: (...args: unknown[]) => Promise<unknown>;
}

/**
 * Envolve `client.invoke` para registrar cada RPC: método, detalhe mínimo da
 * requisição, duração e retorno resumido ou erro (código/mensagem/retry_after).
 * Nunca registra segredos nem conteúdo de arquivos/mensagens — só nomes, ids,
 * tamanhos e tempos. Exportado para teste.
 */
export function instrumentRpc(
  target: RpcInstrumentable,
  log: (line: string) => void,
  now: () => number = Date.now
): void {
  const original = target.invoke;
  if (typeof original !== 'function') return;
  target.invoke = async function (request: unknown, ...rest: unknown[]): Promise<unknown> {
    const method = rpcMethodName(request);
    if (RPC_LOG_SKIP.has(method)) return original.call(target, request, ...rest);
    const detail = rpcRequestDetail(request);
    const t0 = now();
    try {
      const result = await original.call(target, request, ...rest);
      log(`RPC ${method}${detail} ${now() - t0}ms ok${rpcResultDetail(result)}`);
      return result;
    } catch (e) {
      const err = e as { code?: unknown; errorMessage?: unknown; seconds?: unknown; message?: unknown };
      const code = err && err.code !== undefined ? err.code : '';
      const msg = err ? err.errorMessage ?? err.message ?? '' : String(e);
      const retry = err && typeof err.seconds === 'number' ? ` retry_after=${err.seconds}s` : '';
      log(`RPC ${method}${detail} ${now() - t0}ms ERR ${String(code)} ${String(msg)}${retry}`);
      throw e;
    }
  };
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

  constructor({ apiId, apiHash, session, log, cacheDir, onAutoDeleteWarning }: TelegramStorageOptions) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: brand.deviceModel,
      appVersion: brand.appVersion,
      systemVersion: 'Windows',
    }) as unknown as TgClient;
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
    this._instrumentRpc();
  }

  getDcId(): number | null {
    return this.client?.session?.dcId || null;
  }

  /** Instrumenta `client.invoke` (ver {@link instrumentRpc}). */
  private _instrumentRpc(): void {
    const self = this;
    instrumentRpc(this.client as unknown as RpcInstrumentable, (line) => self.log(line));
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

  async me(): Promise<{ id: string; name: string; username: string; phone: string }> {
    const u = await this._measureRtt(() => this.client.getMe());
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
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
    try {
      await this.client.disconnect();
    } catch {}
  }
}