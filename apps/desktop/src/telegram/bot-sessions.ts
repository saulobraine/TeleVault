'use strict';
// Real per-bot MTProto sessions so each accelerator bot owns its own auth_key,
// TCP connection, and FLOOD_WAIT bucket independent of the primary user account.

import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { sendFileWithRandomId } from './send-media';
import bigInt = require('big-integer');
import type { Tuning } from '../tuning';
import type { TgClient, TgMessage, TgUser } from './protocol';
import { MediaDcConnectionPool } from './media-dc-pool';
import type { ByteTokenBucket } from '../byte-token-bucket';
import brand = require('../brand');
import { isPermanentBotAuthError } from './bot-errors';
import {
  isAbortError,
  isCancelledNow,
  isRecoverableWaitError,
  raceCancel,
  raceTimeout,
  type CancellationCheck,
} from '../cancel';

export type BotTgClient = Pick<TgClient, 'disconnect' | 'getSender' | 'sendFile' | 'invoke' | 'invokeWithSender' | 'getMessages'> & {
  session?: { dcId?: number; save?: () => string };
  getInputEntity?: (entity: unknown) => Promise<unknown>;
  uploadFile: (opts: Record<string, unknown>) => Promise<unknown>;
  getResponseMessage: (request: unknown, result: unknown, peer: unknown) => Promise<TgMessage>;
};

export interface BotSessionClient {
  readonly client: BotTgClient;
  readonly pool: MediaDcConnectionPool;
  readonly peerCache: Map<string, unknown>;
}

export type BotSessionFactory = (
  token: string,
  opts: { apiId: number; apiHash: string; tuning: Tuning; log: (...args: unknown[]) => void; uploadByteBucket?: ByteTokenBucket },
) => Promise<{ client: BotTgClient; pool: MediaDcConnectionPool }>;

export interface BotSessionManagerOptions {
  apiId: number;
  apiHash: string;
  getTuning: () => Tuning;
  log?: (...args: unknown[]) => void;
  createSession?: BotSessionFactory;
  uploadByteBucket?: ByteTokenBucket;
  onBotDisabled?: (botId: string, reason: string) => void;
}

export const BOT_ADMIN_ERR_RE = /CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|USER_BANNED_IN_CHANNEL/i;

function extractChannelId(peer: unknown): string | null {
  if (!peer || typeof peer !== 'object') return null;
  const rec = peer as { channelId?: unknown };
  if (rec.channelId === undefined || rec.channelId === null) return null;
  const raw = String(rec.channelId).trim();
  return raw || null;
}

function buildBotInputPeer(chat: unknown, expectedChannelId: string): Api.InputPeerChannel | null {
  if (!chat || typeof chat !== 'object') return null;
  const rec = chat as { id?: unknown; channelId?: unknown; accessHash?: unknown };
  const idVal = rec.channelId ?? rec.id;
  if (idVal === undefined || rec.accessHash === undefined || rec.accessHash === null) return null;
  if (String(idVal) !== expectedChannelId) return null;
  return new Api.InputPeerChannel({
    channelId: bigInt(expectedChannelId),
    accessHash: bigInt(String(rec.accessHash)),
  });
}

function findMatchingBotPeer(chats: unknown, channelId: string): Api.InputPeerChannel | null {
  if (!Array.isArray(chats)) return null;
  for (const chat of chats) {
    const built = buildBotInputPeer(chat, channelId);
    if (built) return built;
  }
  return null;
}

function peerCacheKey(peer: unknown): string {
  const rec = peer as { channelId?: unknown; accessHash?: unknown; chatId?: unknown } | null;
  if (!rec || typeof rec !== 'object') return String(peer ?? 'default');
  if (rec.channelId !== undefined) return `ch:${String(rec.channelId)}:${String(rec.accessHash ?? '')}`;
  if (rec.chatId !== undefined) return `chat:${String(rec.chatId)}`;
  return 'default';
}

function adaptBotClient(raw: TelegramClient): BotTgClient {
  const toTgMessage = (msg: Api.Message): TgMessage => ({
    ...Object.fromEntries(Object.entries(msg)),
    id: Number(msg.id),
    date: msg.date,
    message: msg.message,
  });
  return {
    session: { dcId: raw.session?.dcId, save: () => String(raw.session?.save() ?? '') },
    disconnect: () => raw.disconnect(),
    getInputEntity: (e: unknown) => raw.getInputEntity(e as never),
    invoke: (req: unknown) => raw.invoke(req as Parameters<TelegramClient['invoke']>[0]),
    invokeWithSender: (req: unknown, sender: unknown) => raw.invokeWithSender(req as Parameters<TelegramClient['invokeWithSender']>[0], sender as Parameters<TelegramClient['invokeWithSender']>[1]),
    getMessages: async (peer: unknown, opts: Record<string, unknown>) => (await raw.getMessages(peer as never, opts as never)).map(toTgMessage),
    uploadFile: (opts: Record<string, unknown>) => raw.uploadFile(opts as never),
    getResponseMessage: async (request: unknown, result: unknown, peer: unknown) => toTgMessage(await raw._getResponseMessage(request as never, result as never, peer as never) as Api.Message),
    sendFile: async (peer: unknown, opts: Record<string, unknown>) => {
      const randomId = opts.randomId;
      if (typeof randomId === 'string') {
        const sendOptions = { ...opts };
        delete sendOptions.randomId;
        return toTgMessage(await sendFileWithRandomId(raw, peer, sendOptions, randomId));
      }
      return toTgMessage(await raw.sendFile(peer as never, opts as never));
    },
    getSender: (dcId?: number) => raw.getSender(dcId as number) as Promise<ReturnType<TgClient['getSender']> extends Promise<infer R> ? R : never>,
  };
}

async function defaultCreateBotSession(
  token: string,
  opts: { apiId: number; apiHash: string; tuning: Tuning; log: (...args: unknown[]) => void; uploadByteBucket?: ByteTokenBucket },
): Promise<{ client: BotTgClient; pool: MediaDcConnectionPool }> {
  const raw = new TelegramClient(new StringSession(''), opts.apiId, opts.apiHash, {
    connectionRetries: 5,
    autoReconnect: true,
    deviceModel: brand.deviceModel,
    appVersion: brand.appVersion,
    systemVersion: 'Windows',
  });
  raw.setLogLevel('error' as Parameters<TelegramClient['setLogLevel']>[0]);
  await raw.start({ botAuthToken: token });
  const client = adaptBotClient(raw);
  const dcId = Number(raw.session?.dcId || 1);
  const t = opts.tuning;
  const pool = new MediaDcConnectionPool({
    client,
    dcId,
    mainDcId: dcId,
    lanes: t.uploadLanes,
    minIntervalMs: t.minIntervalMs,
    startIntervalMs: t.startIntervalMs,
    maxIntervalMs: t.maxIntervalMs,
    floodIntervalMs: t.floodIntervalMs,
    floodMarginMs: t.floodMarginMs,
    jitterMs: t.jitterMs,
    cooldownMs: t.cooldownMs,
    increaseFactor: t.increaseFactor,
    decayFactor: t.decayFactor,
    decayEvery: t.decayEvery,
    uploadLimitKibPerSec: t.uploadLimitKibPerSec,
    byteBucket: opts.uploadByteBucket,
    log: opts.log,
  });
  return { client, pool };
}

/** Manages lazily-authenticated MTProto bot sessions and per-bot InputPeer caches. */
export class BotSessionManager {
  private readonly _opts: BotSessionManagerOptions;
  private readonly _sessions = new Map<string, Promise<BotSessionClient>>();
  private readonly _resolved = new Map<string, BotSessionClient>();
  private readonly _disabled = new Map<string, string>();
  private readonly _log: (...args: unknown[]) => void;

  constructor(opts: BotSessionManagerOptions) {
    this._opts = opts;
    this._log = opts.log ?? (() => {});
  }

  isBotDisabled(id: string): boolean {
    return this._disabled.has(id);
  }

  isValidating(token: string): boolean {
    return this._sessions.has(token) && !this._resolved.has(token);
  }

  enableBot(id: string): void {
    this._disabled.delete(id);
  }

  disableBot(id: string, name: string, reason: string): void {
    if (this._disabled.has(id)) return;
    this._disabled.set(id, reason);
    try {
      this._opts.onBotDisabled?.(id, reason);
    } catch (persistError) {
      this._log(`Falha ao persistir desativação automática de ${name}: ${persistError instanceof Error ? persistError.message : String(persistError)}`);
    }
    const message = BOT_ADMIN_ERR_RE.test(reason)
      ? `Bot ${name} precisa ser administrador do canal privado (${reason}). Desabilitado.`
      : `Bot ${name} desabilitado automaticamente: ${reason}.`;
    this._log(message);
  }

  async getOrCreateSession(
    bot: { id: string; name: string; token: string },
    isCancelled?: CancellationCheck,
    timeoutMs?: number,
  ): Promise<BotSessionClient> {
    const existing = this._sessions.get(bot.token);
    if (existing) return this._awaitSession(existing, isCancelled, timeoutMs);

    const factory = this._opts.createSession ?? defaultCreateBotSession;
    let pending: Promise<BotSessionClient>;
    pending = factory(bot.token, {
      apiId: this._opts.apiId,
      apiHash: this._opts.apiHash,
      tuning: this._opts.getTuning(),
      log: this._log,
      uploadByteBucket: this._opts.uploadByteBucket,
    }).then((res) => {
      const entry: BotSessionClient = { client: res.client, pool: res.pool, peerCache: new Map() };
      if (this._sessions.get(bot.token) !== pending) {
        // Session was invalidated or timed out while being created: drop it.
        void Promise.resolve(res.client.disconnect?.()).catch(() => {});
        return entry;
      }
      this._resolved.set(bot.token, entry);
      return entry;
    }).catch((err) => {
      const stillCurrent = this._sessions.get(bot.token) === pending;
      if (stillCurrent) this._sessions.delete(bot.token);
      if (isAbortError(err) || !stillCurrent) throw err;
      const reason = (err as { errorMessage?: string; message?: string })?.errorMessage
        || (err instanceof Error ? err.message : String(err));
      if (isPermanentBotAuthError(err) || BOT_ADMIN_ERR_RE.test(reason)) this.disableBot(bot.id, bot.name, reason);
      throw err;
    });

    this._sessions.set(bot.token, pending);
    try {
      return await this._awaitSession(pending, isCancelled, timeoutMs);
    } catch (err) {
      if (!isRecoverableWaitError(err)) throw err;
      if (this._sessions.get(bot.token) === pending) this._sessions.delete(bot.token);
      throw err;
    }
  }

  /**
   * Drops a cached bot session after a transport timeout and disposes its
   * client so the next getOrCreateSession reconnects with a fresh MTProto sender.
   */
  async invalidateSession(token: string, isCancelled?: CancellationCheck, timeoutMs?: number): Promise<void> {
    const resolved = this._resolved.get(token);
    this._sessions.delete(token);
    this._resolved.delete(token);
    if (!resolved) return;
    try {
      await raceCancel(
        raceTimeout(Promise.resolve().then(() => resolved.client.disconnect()), timeoutMs ?? 0, 'desconectar sessao do bot'),
        isCancelled,
      );
    } catch (err) {
      // Disposing a dead bot client is best-effort; cancellation still propagates.
      if (isAbortError(err)) throw err;
    }
  }

  async resolvePeerForBot(
    session: BotSessionClient,
    primaryPeer: unknown,
    isCancelled?: CancellationCheck,
    timeoutMs?: number,
    requireOwnPeer = false,
  ): Promise<unknown> {
    if (!primaryPeer) return primaryPeer;
    const key = peerCacheKey(primaryPeer);
    const cached = session.peerCache.get(key);
    if (cached) return cached;

    const channelId = extractChannelId(primaryPeer);
    if (!channelId) return primaryPeer;

    const bounded = <T>(promise: Promise<T>, label: string): Promise<T> =>
      raceCancel(raceTimeout(promise, timeoutMs ?? 0, label), isCancelled);
    const client: BotTgClient = session.client;
    if (typeof client.getInputEntity === 'function') {
      const targets: unknown[] = [`-100${channelId}`, new Api.PeerChannel({ channelId: bigInt(channelId) })];
      for (const target of targets) {
        try {
          const entity = await bounded(client.getInputEntity(target), 'resolver entidade do bot');
          const built = buildBotInputPeer(entity, channelId);
          if (built) {
            session.peerCache.set(key, built);
            return built;
          }
        } catch (err) {
          this._rethrowIfInterrupted(err, isCancelled);
        }
      }
    }
    if (typeof client.invoke === 'function') {
      try {
        const diff = (await bounded(
          client.invoke(new Api.updates.GetDifference({ pts: 1, date: 1, qts: 0 })) as Promise<{ chats?: unknown[] } | null>,
          'resolver peer do bot (difference)',
        )) as { chats?: unknown[] } | null;
        const fromDiff = findMatchingBotPeer(diff?.chats, channelId);
        if (fromDiff) {
          session.peerCache.set(key, fromDiff);
          return fromDiff;
        }
      } catch (err) {
        this._rethrowIfInterrupted(err, isCancelled);
      }
      try {
        const res = (await bounded(
          client.invoke(new Api.channels.GetChannels({
            id: [new Api.InputChannel({ channelId: bigInt(channelId), accessHash: bigInt(0) })],
          })) as Promise<{ chats?: unknown[] } | null>,
          'resolver peer do bot (channels)',
        )) as { chats?: unknown[] } | null;
        const fromChannels = findMatchingBotPeer(res?.chats, channelId);
        if (fromChannels) {
          session.peerCache.set(key, fromChannels);
          return fromChannels;
        }
      } catch (err) {
        this._rethrowIfInterrupted(err, isCancelled);
      }
    }
    if (requireOwnPeer) throw Object.assign(new Error('CHANNEL_PRIVATE: bot não conseguiu resolver o canal com a própria sessão.'), { code: 'EBOTPEERUNRESOLVED' });
    return primaryPeer;
  }

  private _awaitSession(
    pending: Promise<BotSessionClient>,
    isCancelled?: CancellationCheck,
    timeoutMs?: number,
  ): Promise<BotSessionClient> {
    const bounded = raceTimeout(pending, timeoutMs ?? 0, 'criar sessao do bot');
    return raceCancel(bounded, isCancelled);
  }

  private _rethrowIfInterrupted(error: unknown, isCancelled?: CancellationCheck): void {
    if (isRecoverableWaitError(error) || isCancelledNow(isCancelled)) throw error;
  }

  async disposeAll(): Promise<void> {
    const sessions = [...this._resolved.values()];
    this._sessions.clear();
    this._resolved.clear();
    this._disabled.clear();
    for (const s of sessions) {
      try { await s.client.disconnect(); } catch {}
    }
  }
}
