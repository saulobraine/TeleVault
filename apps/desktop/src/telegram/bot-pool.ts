'use strict';
// Multi-bot upload pool inspired by TGCloud: isolates FLOOD_WAIT per bot token
// and rotates immediately to a free bot (or falls back to primary / soonest recovery).

import { MediaDcConnectionPool } from './media-dc-pool';
import type { PoolLane, SenderProvider } from './media-dc-pool';
import type { TgClient, TgSender } from './protocol';
import { BOT_ADMIN_ERR_RE, type BotSessionManager, type BotTgClient } from './bot-sessions';
import { isRecoverableWaitError, raceCancel, sleepCancelable, type CancellationCheck } from '../cancel';
import { getFloodWaitSeconds, isPermanentBotAuthError } from './bot-errors';

export interface BotPoolEntry {
  readonly id: string;
  name: string;
  readonly token: string | null;
  readonly isPrimary: boolean;
  pool: MediaDcConnectionPool;
  client?: BotTgClient;
  rateLimitedUntil: number;
  inFlight: number;
  floods: number;
  isDisabled?: boolean;
  disabledReason?: string;
  lastError?: string;
  unavailableUntil?: number;
}

export interface BotPoolInputEntry {
  id?: string;
  name?: string;
  token: string;
  enabled?: boolean;
  disabledReason?: string;
}

export interface BotLease {
  readonly bot: BotPoolEntry;
  readonly lane: PoolLane;
  /** Pool captured at acquire time; release/sender must not follow a later entry.pool swap. */
  readonly pool?: MediaDcConnectionPool;
}

export interface BotPoolOptions {
  primaryPool: MediaDcConnectionPool;
  primaryClient?: BotTgClient;
  tokens?: readonly string[];
  bots?: readonly BotPoolInputEntry[];
  sessionManager?: BotSessionManager;
  createBotPool?: (token: string, index: number) => MediaDcConnectionPool;
  createBotClient?: (token: string, index: number) => SenderProvider;
  lanesPerBot?: number;
  now?: () => number;
  log?: (...args: unknown[]) => void;
  /** Bounds bot session creation / peer resolution waits (default 45s). */
  waitTimeoutMs?: number;
}

function normalizeBotInputs(bots?: readonly BotPoolInputEntry[], tokens?: readonly string[]): Array<{ id: string; name: string; token: string; enabled?: boolean; disabledReason?: string }> {
  const seen = new Set<string>();
  const clean: Array<{ id: string; name: string; token: string; enabled?: boolean; disabledReason?: string }> = [];
  if (Array.isArray(bots) && bots.length > 0) {
    for (let i = 0; i < bots.length; i++) {
      const raw = bots[i];
      const token = typeof raw?.token === 'string' ? raw.token.trim() : '';
      if (!token || seen.has(token)) continue;
      seen.add(token);
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `bot-${clean.length + 1}`;
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Bot ${clean.length + 1}`;
      clean.push({ id, name, token, enabled: raw.enabled !== false, disabledReason: raw.disabledReason });
    }
    return clean;
  }
  if (!Array.isArray(tokens)) return clean;
  for (const raw of tokens) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push({ id: `bot-${clean.length + 1}`, name: `Bot ${clean.length + 1}`, token: trimmed });
  }
  return clean;
}

function pickLeastBusyRoundRobin(entries: readonly BotPoolEntry[], freeSet: Set<BotPoolEntry>, cursor: number): { entry: BotPoolEntry; nextCursor: number } {
  let minInFlight = Infinity;
  for (const entry of freeSet) {
    if (entry.inFlight < minInFlight) minInFlight = entry.inFlight;
  }
  const len = entries.length;
  for (let offset = 0; offset < len; offset++) {
    const idx = (cursor + offset) % len;
    const candidate = entries[idx];
    if (freeSet.has(candidate) && candidate.inFlight === minInFlight) {
      return { entry: candidate, nextCursor: (idx + 1) % len };
    }
  }
  const fallback = freeSet.values().next().value as BotPoolEntry;
  return { entry: fallback, nextCursor: (cursor + 1) % len };
}

function pickSoonestRecovery(entries: readonly BotPoolEntry[]): BotPoolEntry {
  let best = entries[0];
  for (let i = 1; i < entries.length; i++) {
    const candidate = entries[i];
    if (candidate.rateLimitedUntil < best.rateLimitedUntil) {
      best = candidate;
      continue;
    }
    if (candidate.rateLimitedUntil === best.rateLimitedUntil && candidate.inFlight < best.inFlight) {
      best = candidate;
    }
  }
  return best;
}

/** Coordinates uploads across optional admin bot tokens and the primary account pool. */
export class BotPool {
  private readonly _entries: BotPoolEntry[];
  private readonly _primary: BotPoolEntry;
  private readonly _now: () => number;
  private readonly _log: (...args: unknown[]) => void;
  private readonly _sessionManager?: BotSessionManager;
  private readonly _options: BotPoolOptions;
  private readonly _waitTimeoutMs: number;
  private readonly _recoveries = new WeakMap<BotPoolEntry, Promise<void>>();
  private _rrCursor = 0;

  constructor(options: BotPoolOptions) {
    this._options = options;
    this._now = options.now ?? Date.now;
    this._log = options.log ?? (() => {});
    this._sessionManager = options.sessionManager;
    this._waitTimeoutMs = Math.max(0, Math.floor(Number(options.waitTimeoutMs) || 45_000));
    this._primary = {
      id: 'primary',
      name: 'Principal',
      token: null,
      isPrimary: true,
      pool: options.primaryPool,
      client: options.primaryClient,
      rateLimitedUntil: 0,
      inFlight: 0,
      floods: 0,
    };
    const botInputs = normalizeBotInputs(options.bots, options.tokens);
    const botEntries = botInputs.map((bot, index) => this._buildBotEntry(bot, index, options));
    this._entries = [...botEntries, this._primary];
  }

  private _buildBotEntry(bot: { id: string; name: string; token: string; enabled?: boolean; disabledReason?: string }, index: number, options: BotPoolOptions): BotPoolEntry {
    const pool = options.createBotPool
      ? options.createBotPool(bot.token, index)
      : (this._sessionManager ? options.primaryPool : this._defaultPoolForBot(bot.token, index, options));
    return {
      id: bot.id,
      name: bot.name,
      token: bot.token,
      isPrimary: false,
      pool,
      rateLimitedUntil: 0,
      inFlight: 0,
      floods: 0,
      isDisabled: bot.enabled === false || (this._sessionManager?.isBotDisabled(bot.id) ?? false),
      disabledReason: bot.disabledReason,
    };
  }

  private _defaultPoolForBot(token: string, index: number, options: BotPoolOptions): MediaDcConnectionPool {
    if (!options.createBotClient) {
      throw new Error(`createBotPool or createBotClient is required for bot token #${index + 1}`);
    }
    return new MediaDcConnectionPool({
      client: options.createBotClient(token, index),
      lanes: options.lanesPerBot ?? options.primaryPool.laneCount,
      now: this._now,
      log: this._log,
    });
  }

  get botCount(): number {
    return this._entries.filter((entry) => !entry.isPrimary).length;
  }

  get laneCount(): number {
    let total = 0;
    for (const entry of this._entries) {
      if (!entry.isPrimary) total += entry.pool.laneCount;
    }
    return total > 0 ? total : this._primary.pool.laneCount;
  }

  entries(): readonly BotPoolEntry[] {
    return this._entries;
  }

  primaryEntry(): BotPoolEntry {
    return this._primary;
  }

  enableBot(botId: string): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry || entry.isPrimary) return;
    this._sessionManager?.enableBot(botId);
    entry.isDisabled = false;
    delete entry.disabledReason;
    delete entry.lastError;
    delete entry.unavailableUntil;
  }

  disableBot(botId: string, reason: string): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry || entry.isPrimary) return;
    entry.isDisabled = true;
    entry.disabledReason = reason;
    entry.lastError = undefined;
    entry.unavailableUntil = undefined;
    this._sessionManager?.disableBot(entry.id, entry.name, reason);
  }

  /** Applies account toggles while preserving objects held by active leases. */
  configureBots(bots: readonly BotPoolInputEntry[]): void {
    const current = new Map(this._entries.filter((entry) => !entry.isPrimary).map((entry) => [entry.id, entry]));
    const next = normalizeBotInputs(bots);
    const configured = next.map((bot, index) => {
      const previous = current.get(bot.id);
      if (previous && previous.token === bot.token) {
        previous.name = bot.name;
        if (bot.enabled !== false) this._sessionManager?.enableBot(bot.id);
        previous.isDisabled = bot.enabled === false || (this._sessionManager?.isBotDisabled(bot.id) ?? false);
        previous.disabledReason = bot.disabledReason;
        return previous;
      }
      if (bot.enabled !== false) this._sessionManager?.enableBot(bot.id);
      return this._buildBotEntry(bot, index, this._options);
    });
    const retained = new Set(configured);
    for (const entry of current.values()) {
      if (retained.has(entry)) continue;
      entry.isDisabled = true;
      entry.disabledReason = 'Conta removida ou credencial substituída';
    }
    this._entries.splice(0, this._entries.length, ...configured, this._primary);
  }

  /** Selects least-busy healthy worker (bots + primary) with round-robin tie-break, or soonest recovery. */
  selectBot(): BotPoolEntry {
    const now = this._now();
    const enabled = this._entries.filter((entry) => !entry.isDisabled);
    const free = enabled.filter((entry) => entry.rateLimitedUntil <= now);
    if (free.length > 0) {
      const { entry, nextCursor } = pickLeastBusyRoundRobin(this._entries, new Set(free), this._rrCursor);
      this._rrCursor = nextCursor;
      return entry;
    }
    return pickSoonestRecovery(enabled.length > 0 ? enabled : [this._primary]);
  }

  /** Acquires a worker entry, increments inFlight, and ensures bot session is ready. */
  async acquireEntry(preferredId?: string, isCancelled?: CancellationCheck, maxInFlight = Number.POSITIVE_INFINITY): Promise<BotPoolEntry> {
    const capacity = Number.isFinite(maxInFlight) ? Math.max(1, Math.floor(maxInFlight)) : Number.POSITIVE_INFINITY;
    let selected: BotPoolEntry | undefined;
    if (preferredId) {
      selected = this._entries.find((entry) => entry.id === preferredId);
      if (selected?.isDisabled) {
        throw Object.assign(new Error(`Conta Telegram da publicação está desabilitada: ${preferredId}`), { code: 'EUPLOADOWNERUNAVAILABLE' });
      }
      if (selected && selected.rateLimitedUntil > this._now()) {
        throw Object.assign(new Error(`Conta Telegram ${preferredId} limitada por FLOOD_WAIT até ${new Date(selected.rateLimitedUntil).toISOString()}.`), { code: 'EUPLOADOWNERUNAVAILABLE', retryAfterMs: selected.rateLimitedUntil - this._now() });
      }
      while (selected && selected.inFlight >= capacity && !selected.isDisabled) await sleepCancelable(25, isCancelled);
    } else {
      while (!selected) {
        const now = this._now();
        const available = this._entries.filter((entry) => !entry.isDisabled && entry.rateLimitedUntil <= now && entry.inFlight < capacity);
        if (available.length) {
          const picked = pickLeastBusyRoundRobin(this._entries, new Set(available), this._rrCursor);
          selected = picked.entry;
          this._rrCursor = picked.nextCursor;
          break;
        }
        const capacityAvailable = this._entries.filter((entry) => !entry.isDisabled && entry.inFlight < capacity);
        const soonest = capacityAvailable.reduce((value, entry) => Math.min(value, entry.rateLimitedUntil), Number.POSITIVE_INFINITY);
        const waitMs = capacityAvailable.length > 0 && Number.isFinite(soonest) && soonest > now
          ? Math.min(soonest - now, 60_000)
          : 25;
        await sleepCancelable(Math.max(1, waitMs), isCancelled);
      }
    }
    if (!selected) {
      throw Object.assign(new Error(`Conta Telegram da publicação não está configurada: ${preferredId}`), { code: 'EUPLOADOWNERUNAVAILABLE' });
    }
    if (preferredId && selected.isDisabled) {
      throw Object.assign(new Error(`Conta Telegram da publicação está desabilitada: ${preferredId}`), { code: 'EUPLOADOWNERUNAVAILABLE' });
    }
    selected.inFlight += 1;
    if (selected.isPrimary || !selected.token || !this._sessionManager) return selected;
    try {
      const session = await this._sessionManager.getOrCreateSession({
        id: selected.id,
        name: selected.name,
        token: selected.token,
      }, isCancelled, this._waitTimeoutMs);
      selected.client = session.client;
      selected.pool = session.pool;
      selected.lastError = undefined;
      selected.unavailableUntil = undefined;
      return selected;
    } catch (err) {
      selected.inFlight = Math.max(0, selected.inFlight - 1);
      if (isRecoverableWaitError(err)) throw err;
      if (getFloodWaitSeconds(err) > 0) {
        const seconds = getFloodWaitSeconds(err) || 5;
        this.reportFlood(selected.id, seconds);
        if (preferredId) throw err;
        const now = this._now();
        const alternatives = this._entries.filter((entry) => !entry.isDisabled && entry.id !== selected!.id && entry.rateLimitedUntil <= now && entry.inFlight < capacity);
        if (!alternatives.length) throw err;
        const botAlternatives = alternatives.filter((entry) => !entry.isPrimary);
        const candidates = botAlternatives.length ? botAlternatives : alternatives;
        const picked = pickLeastBusyRoundRobin(this._entries, new Set(candidates), this._rrCursor);
        this._rrCursor = picked.nextCursor;
        return this.acquireEntry(picked.entry.id, isCancelled, capacity);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isPermanentBotAuthError(err) || BOT_ADMIN_ERR_RE.test(msg)) this.disableBot(selected.id, msg);
      else {
        selected.lastError = msg;
        selected.unavailableUntil = this._now() + 30_000;
      }
      if (preferredId) throw err;
      while (this._primary.inFlight >= capacity) await sleepCancelable(25, isCancelled);
      this._primary.inFlight += 1;
      return this._primary;
    }
  }

  /** Decrements inFlight on a previously acquired worker entry. */
  releaseEntry(entry: BotPoolEntry): void {
    entry.inFlight = Math.max(0, entry.inFlight - 1);
  }

  /** Acquires primary entry directly (e.g., on fallback) and increments its inFlight. */
  acquirePrimaryEntry(): BotPoolEntry {
    this._primary.inFlight += 1;
    return this._primary;
  }

  /**
   * Prefer a different healthy auxiliary account when replacing a failed owner.
   * The primary account is the final fallback, not the first choice after a
   * permanent auxiliary-account failure.
   */
  async acquireReplacementEntry(excludedId: string, isCancelled?: CancellationCheck, maxInFlight = Number.POSITIVE_INFINITY): Promise<BotPoolEntry> {
    const now = this._now();
    const candidates = this._entries
      .filter((entry) => !entry.isPrimary && entry.id !== excludedId && !entry.isDisabled && entry.rateLimitedUntil <= now)
      .sort((a, b) => a.inFlight - b.inFlight);
    if (candidates.length > 0) {
      return this.acquireEntry(candidates[0].id, isCancelled, maxInFlight);
    }
    return this.acquireEntry(undefined, isCancelled, maxInFlight);
  }

  async acquire(bytes?: number, isCancelled?: CancellationCheck): Promise<BotLease> {
    const bot = this.selectBot();
    const pool = bot.pool;
    bot.inFlight += 1;
    try {
      const lane = await pool.acquire(bytes, isCancelled);
      return { bot, lane, pool };
    } catch (error) {
      bot.inFlight = Math.max(0, bot.inFlight - 1);
      throw error;
    }
  }

  release(lease: BotLease): void {
    lease.bot.inFlight = Math.max(0, lease.bot.inFlight - 1);
    (lease.pool ?? lease.bot.pool).release(lease.lane);
  }

  async senderFor(lease: BotLease, isCancelled?: CancellationCheck): Promise<TgSender> {
    return (lease.pool ?? lease.bot.pool).sender(isCancelled);
  }

  /**
   * Recovers the transport of the entry that just timed out: reconnects the
   * primary client or drops and recreates the bot session so the next sender
   * is fresh instead of the dead MTProto sender cached forever. Single-flight
   * per entry: concurrent timed-out workers share one invalidation/reconnect.
   */
  recoverAfterTimeout(entry: BotPoolEntry, isCancelled?: CancellationCheck, timeoutMs?: number): Promise<void> {
    const waitMs = timeoutMs ?? this._waitTimeoutMs;
    if (!this._recoveries.has(entry)) {
      const recovery = this._recoverEntry(entry, waitMs)
        .finally(() => {
          if (this._recoveries.get(entry) === recovery) this._recoveries.delete(entry);
        });
      this._recoveries.set(entry, recovery);
    }
    return raceCancel(this._recoveries.get(entry) as Promise<void>, isCancelled);
  }

  private async _recoverEntry(entry: BotPoolEntry, waitMs: number): Promise<void> {
    if (entry.isPrimary || !this._sessionManager || !entry.token) {
      await entry.pool.invalidateSender(undefined, waitMs);
      return;
    }
    await this._sessionManager.invalidateSession(entry.token, undefined, waitMs);
    try {
      const session = await this._sessionManager.getOrCreateSession({
        id: entry.id,
        name: entry.name,
        token: entry.token,
      }, undefined, waitMs);
      entry.client = session.client;
      entry.pool = session.pool;
    } catch (err) {
      await entry.pool.invalidateSender(undefined, waitMs).catch(() => {});
      throw err;
    }
  }

  reportSuccess(botId: string, pool?: MediaDcConnectionPool): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry) return;
    (pool ?? entry.pool).notifySuccess();
  }

  getStatusSnapshot(): Array<{
    id: string;
    name: string;
    healthStatus: 'healthy' | 'limited' | 'validating' | 'unavailable' | 'disabled';
    rateLimitedUntil?: number;
    inFlight: number;
    floods: number;
    disabledReason?: string;
    lastError?: string;
  }> {
    const now = this._now();
    return this._entries.filter((entry) => !entry.isPrimary).map((entry) => {
      const healthStatus = entry.isDisabled
        ? 'disabled'
        : (entry.rateLimitedUntil > now
          ? 'limited'
          : (entry.unavailableUntil && entry.unavailableUntil > now
            ? 'unavailable'
            : (entry.token && this._sessionManager?.isValidating(entry.token) ? 'validating' : 'healthy')));
      return {
        id: entry.id,
        name: entry.name,
        healthStatus,
        ...(entry.rateLimitedUntil > now ? { rateLimitedUntil: entry.rateLimitedUntil } : {}),
        inFlight: entry.inFlight,
        floods: entry.floods,
        ...(entry.disabledReason ? { disabledReason: entry.disabledReason } : {}),
        ...(entry.unavailableUntil && entry.unavailableUntil > now && entry.lastError ? { lastError: entry.lastError } : {}),
      };
    });
  }

  reportFlood(botId: string, seconds = 0, pool?: MediaDcConnectionPool): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry) return;
    const waitSeconds = Math.max(1, seconds || 5);
    entry.floods += 1;
    entry.rateLimitedUntil = this._now() + waitSeconds * 1000;
    entry.lastError = undefined;
    entry.unavailableUntil = undefined;
    (pool ?? entry.pool).notifyFlood(seconds);
    this._log(`BotPool: ${entry.name} (${entry.id}) em FLOOD_WAIT (${waitSeconds}s), rotacionando para próximo worker livre.`);
  }
}
