import crypto = require('node:crypto');

export interface GlobalBotRegistration {
  id: string;
  /** Stable credential/session identity. It is hashed immediately and never retained. */
  identity: string;
  enabled?: boolean;
  healthy?: boolean;
}

export interface GlobalBotAcquireRequest {
  flowId: string;
  partIndex: number;
  eligibleBotIds?: readonly string[];
  signal?: AbortSignal;
}

export interface GlobalBotReservation {
  readonly reservationId: string;
  readonly botId: string;
  readonly botKey: string;
  readonly flowId: string;
  readonly partIndex: number;
}

interface BotRecord {
  readonly key: string;
  readonly aliases: Set<string>;
  enabled: boolean;
  healthy: boolean;
  cooldownUntil: number;
  activeReservation: string | null;
  lastUsedAt: number;
}

interface Waiter {
  request: GlobalBotAcquireRequest;
  resolve: (reservation: GlobalBotReservation) => void;
  reject: (error: Error) => void;
  abort?: () => void;
}

function abortError(): Error {
  return Object.assign(new Error('Reserva de bot cancelada.'), { name: 'AbortError', code: 'ECONNABORTED' });
}

/** Process-wide, capacity-one coordinator for logical Telegram publications. */
export class GlobalBotScheduler {
  private readonly _now: () => number;
  private readonly _botsByKey = new Map<string, BotRecord>();
  private readonly _botKeyById = new Map<string, string>();
  private readonly _flows = new Map<string, Waiter[]>();
  private _flowOrder: string[] = [];
  private _cursor = 0;
  private _cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private _shuttingDown = false;
  private readonly _maxQueued: number;

  constructor(now: () => number = Date.now, maxQueued = 4096) {
    this._now = now;
    this._maxQueued = Number.isSafeInteger(maxQueued) ? Math.max(0, Math.min(100_000, maxQueued)) : 4096;
  }

  registerBot(registration: GlobalBotRegistration): string {
    if (!registration.id.trim() || !registration.identity) throw new Error('Identidade do bot inv√°lida.');
    const key = crypto.createHash('sha256').update(registration.identity, 'utf8').digest('hex');
    const previousKey = this._botKeyById.get(registration.id);
    if (previousKey && previousKey !== key) this.unregisterBot(registration.id);
    let bot = this._botsByKey.get(key);
    if (!bot) {
      bot = {
        key,
        aliases: new Set(),
        enabled: registration.enabled !== false,
        healthy: registration.healthy !== false,
        cooldownUntil: 0,
        activeReservation: null,
        lastUsedAt: 0,
      };
      this._botsByKey.set(key, bot);
    } else {
      // A fresh alias registration represents current configuration state.
      // Do not permanently poison a shared credential because an older pool was disabled.
      bot.enabled = registration.enabled !== false;
      bot.healthy = registration.healthy !== false;
    }
    bot.aliases.add(registration.id);
    this._botKeyById.set(registration.id, key);
    this._dispatch();
    return key;
  }

  unregisterBot(botId: string): void {
    const key = this._botKeyById.get(botId);
    if (!key) return;
    this._botKeyById.delete(botId);
    const bot = this._botsByKey.get(key);
    if (!bot) return;
    bot.aliases.delete(botId);
    if (bot.aliases.size === 0) {
      bot.enabled = false;
      if (!bot.activeReservation) this._botsByKey.delete(key);
    }
    this._dispatch();
  }

  setBotHealth(botId: string, healthy: boolean): void {
    const bot = this._getBot(botId);
    if (!bot) return;
    bot.healthy = healthy;
    this._dispatch();
  }

  setBotEnabled(botId: string, enabled: boolean): void {
    const bot = this._getBot(botId);
    if (!bot) return;
    bot.enabled = enabled;
    this._dispatch();
  }

  reportFloodWait(botId: string, seconds: number): number {
    const bot = this._getBot(botId);
    if (!bot) return 0;
    const waitMs = Math.max(1, Math.floor(Number(seconds) || 1)) * 1000;
    bot.cooldownUntil = Math.max(bot.cooldownUntil, this._now() + waitMs);
    this._scheduleCooldownWake();
    return bot.cooldownUntil;
  }

  acquire(request: GlobalBotAcquireRequest): Promise<GlobalBotReservation> {
    if (this._shuttingDown) return Promise.reject(Object.assign(new Error('Scheduler est√° encerrando.'), { code: 'ESCHEDULERSHUTDOWN' }));
    if (!request.flowId.trim() || !Number.isSafeInteger(request.partIndex) || request.partIndex < 0) {
      return Promise.reject(new Error('Pedido de reserva inv√°lido.'));
    }
    if (request.signal?.aborted) return Promise.reject(abortError());

    const queued = [...this._flows.values()].reduce((total, queue) => total + queue.length, 0);
    if (queued >= this._maxQueued) {
      return Promise.reject(Object.assign(new Error('Fila global de bots cheia.'), { code: 'EBOTQUEUEFULL' }));
    }

    return new Promise((resolve, reject) => {
      const waiter: Waiter = { request, resolve, reject };
      if (request.signal) {
        waiter.abort = () => {
          this._removeWaiter(waiter);
          reject(abortError());
          this._dispatch();
        };
        request.signal.addEventListener('abort', waiter.abort, { once: true });
      }
      const queue = this._flows.get(request.flowId) ?? [];
      if (queue.length === 0) this._flowOrder.push(request.flowId);
      queue.push(waiter);
      this._flows.set(request.flowId, queue);
      this._dispatch();
    });
  }

  /** Reconstitutes a durable lease after restart before any new work is dispatched. */
  restoreReservation(input: {
    reservationId: string;
    botId: string;
    flowId: string;
    partIndex: number;
  }): GlobalBotReservation {
    if (!input.reservationId.trim() || !input.botId.trim() || !input.flowId.trim()
      || !Number.isSafeInteger(input.partIndex) || input.partIndex < 0) {
      throw Object.assign(new Error('Lease persistido inv·lido.'), { code: 'EINVALIDBOTRESERVATION' });
    }
    const bot = this._getBot(input.botId);
    if (!bot) {
      throw Object.assign(new Error(`Identidade do bot n„o registrada para recuperar lease: ${input.botId}`), { code: 'EBOTIDENTITYMISSING' });
    }
    if (bot.activeReservation && bot.activeReservation !== input.reservationId) {
      throw Object.assign(new Error(`Bot ${input.botId} j· possui outra reserva ativa.`), { code: 'EBOTRESERVED' });
    }
    bot.activeReservation = input.reservationId;
    return {
      reservationId: input.reservationId,
      botId: input.botId,
      botKey: bot.key,
      flowId: input.flowId,
      partIndex: input.partIndex,
    };
  }
  /** Release only after the caller has proven that no RPC is pending or ambiguous. */
  release(reservation: GlobalBotReservation): boolean {
    const bot = this._botsByKey.get(reservation.botKey);
    if (!bot || bot.activeReservation !== reservation.reservationId) return false;
    bot.activeReservation = null;
    bot.lastUsedAt = this._now();
    if (!bot.enabled && bot.aliases.size === 0) this._botsByKey.delete(bot.key);
    this._dispatch();
    return true;
  }

  getSnapshot(): {
    bots: Array<{ botIds: string[]; busy: boolean; healthy: boolean; enabled: boolean; cooldownUntil: number }>;
    queued: number;
    active: number;
  } {
    const bots = [...this._botsByKey.values()].map((bot) => ({
      botIds: [...bot.aliases],
      busy: bot.activeReservation !== null,
      healthy: bot.healthy,
      enabled: bot.enabled,
      cooldownUntil: bot.cooldownUntil,
    }));
    return {
      bots,
      queued: [...this._flows.values()].reduce((total, queue) => total + queue.length, 0),
      active: bots.filter((bot) => bot.busy).length,
    };
  }

  shutdown(): void {
    this._shuttingDown = true;
    if (this._cooldownTimer) clearTimeout(this._cooldownTimer);
    this._cooldownTimer = null;
    for (const queue of this._flows.values()) {
      for (const waiter of queue) {
        if (waiter.abort && waiter.request.signal) waiter.request.signal.removeEventListener('abort', waiter.abort);
        waiter.reject(Object.assign(new Error('Scheduler est√° encerrando.'), { code: 'ESCHEDULERSHUTDOWN' }));
      }
    }
    this._flows.clear();
    this._flowOrder = [];
  }

  private _getBot(botId: string): BotRecord | undefined {
    const key = this._botKeyById.get(botId);
    return key ? this._botsByKey.get(key) : undefined;
  }

  private _removeWaiter(waiter: Waiter): void {
    const flowId = waiter.request.flowId;
    const queue = this._flows.get(flowId);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      this._flows.delete(flowId);
      this._flowOrder = this._flowOrder.filter((id) => id !== flowId);
      this._cursor = this._flowOrder.length ? this._cursor % this._flowOrder.length : 0;
    }
    if (waiter.abort && waiter.request.signal) waiter.request.signal.removeEventListener('abort', waiter.abort);
  }

  private _dispatch(): void {
    if (this._shuttingDown || this._flowOrder.length === 0) return;
    let madeProgress = true;
    while (madeProgress && this._flowOrder.length > 0) {
      madeProgress = false;
      const flowCount = this._flowOrder.length;
      for (let offset = 0; offset < flowCount; offset++) {
        const index = (this._cursor + offset) % flowCount;
        const flowId = this._flowOrder[index];
        const queue = this._flows.get(flowId);
        const waiter = queue?.[0];
        if (!waiter) continue;
        const eligibleIds = waiter.request.eligibleBotIds;
        const candidates = [...this._botsByKey.values()].filter((bot) => {
          if (!bot.enabled || !bot.healthy || bot.activeReservation || bot.cooldownUntil > this._now()) return false;
          return !eligibleIds || [...bot.aliases].some((id) => eligibleIds.includes(id));
        });
        if (candidates.length === 0) continue;
        candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        const bot = candidates[0];
        const botId = [...bot.aliases].find((id) => !eligibleIds || eligibleIds.includes(id));
        if (!botId) continue;
        const reservationId = crypto.randomUUID();
        bot.activeReservation = reservationId;
        this._removeWaiter(waiter);
        if (waiter.abort && waiter.request.signal) waiter.request.signal.removeEventListener('abort', waiter.abort);
        waiter.resolve({
          reservationId,
          botId,
          botKey: bot.key,
          flowId,
          partIndex: waiter.request.partIndex,
        });
        this._cursor = this._flowOrder.length ? (index + 1) % this._flowOrder.length : 0;
        madeProgress = true;
        break;
      }
    }
    this._scheduleCooldownWake();
  }

  private _scheduleCooldownWake(): void {
    if (this._cooldownTimer) clearTimeout(this._cooldownTimer);
    this._cooldownTimer = null;
    if (this._shuttingDown || this._flowOrder.length === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const bot of this._botsByKey.values()) {
      if (bot.enabled && bot.healthy && bot.activeReservation === null && bot.cooldownUntil > this._now()) {
        earliest = Math.min(earliest, bot.cooldownUntil);
      }
    }
    if (!Number.isFinite(earliest)) return;
    this._cooldownTimer = setTimeout(() => {
      this._cooldownTimer = null;
      this._dispatch();
    }, Math.max(1, earliest - this._now()));
    this._cooldownTimer.unref?.();
  }
}

export const globalBotScheduler = new GlobalBotScheduler();
