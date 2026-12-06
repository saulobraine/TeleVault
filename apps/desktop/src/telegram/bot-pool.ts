'use strict';
// Multi-bot upload pool inspired by TGCloud: isolates FLOOD_WAIT per bot token
// and rotates immediately to a free bot (or falls back to primary / soonest recovery).

import { MediaDcConnectionPool } from './media-dc-pool';
import type { PoolLane, SenderProvider } from './media-dc-pool';
import type { TgSender } from './protocol';

export interface BotPoolEntry {
  readonly id: string;
  readonly token: string | null;
  readonly isPrimary: boolean;
  readonly pool: MediaDcConnectionPool;
  rateLimitedUntil: number;
  inFlight: number;
  floods: number;
}

export interface BotLease {
  readonly bot: BotPoolEntry;
  readonly lane: PoolLane;
}

export interface BotPoolOptions {
  primaryPool: MediaDcConnectionPool;
  tokens?: readonly string[];
  createBotPool?: (token: string, index: number) => MediaDcConnectionPool;
  createBotClient?: (token: string, index: number) => SenderProvider;
  lanesPerBot?: number;
  now?: () => number;
  log?: (...args: unknown[]) => void;
}

function normalizeTokens(tokens?: readonly string[]): string[] {
  if (!Array.isArray(tokens)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of tokens) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
  }
  return clean;
}

function pickLeastBusy(entries: readonly BotPoolEntry[]): BotPoolEntry {
  let best = entries[0];
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].inFlight < best.inFlight) best = entries[i];
  }
  return best;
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

  constructor(options: BotPoolOptions) {
    this._now = options.now ?? Date.now;
    this._log = options.log ?? (() => {});
    this._primary = {
      id: 'primary',
      token: null,
      isPrimary: true,
      pool: options.primaryPool,
      rateLimitedUntil: 0,
      inFlight: 0,
      floods: 0,
    };
    const tokens = normalizeTokens(options.tokens);
    const botEntries = tokens.map((token, index) => this._buildBotEntry(token, index, options));
    this._entries = [...botEntries, this._primary];
  }

  private _buildBotEntry(token: string, index: number, options: BotPoolOptions): BotPoolEntry {
    const pool = options.createBotPool
      ? options.createBotPool(token, index)
      : this._defaultPoolForBot(token, index, options);
    return {
      id: `bot-${index + 1}`,
      token,
      isPrimary: false,
      pool,
      rateLimitedUntil: 0,
      inFlight: 0,
      floods: 0,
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

  /** Selects a free bot first, then free primary, then the entry recovering soonest. */
  selectBot(): BotPoolEntry {
    const now = this._now();
    const freeBots = this._entries.filter((entry) => !entry.isPrimary && entry.rateLimitedUntil <= now);
    if (freeBots.length > 0) return pickLeastBusy(freeBots);
    if (this._primary.rateLimitedUntil <= now) return this._primary;
    return pickSoonestRecovery(this._entries);
  }

  async acquire(): Promise<BotLease> {
    const bot = this.selectBot();
    bot.inFlight += 1;
    try {
      const lane = await bot.pool.acquire();
      return { bot, lane };
    } catch (error) {
      bot.inFlight = Math.max(0, bot.inFlight - 1);
      throw error;
    }
  }

  release(lease: BotLease): void {
    lease.bot.inFlight = Math.max(0, lease.bot.inFlight - 1);
    lease.bot.pool.release(lease.lane);
  }

  async senderFor(lease: BotLease): Promise<TgSender> {
    return lease.bot.pool.sender();
  }

  reportSuccess(botId: string): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry) return;
    entry.pool.notifySuccess();
  }

  reportFlood(botId: string, seconds = 0): void {
    const entry = this._entries.find((item) => item.id === botId);
    if (!entry) return;
    const waitSeconds = Math.max(1, seconds || 5);
    entry.floods += 1;
    entry.rateLimitedUntil = this._now() + waitSeconds * 1000;
    entry.pool.notifyFlood(seconds);
    this._log(`BotPool: ${entry.id} em FLOOD_WAIT (${waitSeconds}s), rotacionando para próximo worker livre.`);
  }
}
