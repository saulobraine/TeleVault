'use strict';
// Dedicated upload transport: ONE multiplexed MTProto sender plus a SINGLE
// global adaptive rate gate shared by every part/media send.
//
// Why one global gate and not one limiter per "lane": FLOOD_WAIT is per
// account/DC, so N independent limiters add their rates together and then
// re-fire as a synchronised burst -> constant flood. One gate (see
// ChunkRateLimiter, AIMD) caps the aggregate rate and pauses everything on a
// flood, while still allowing a small amount of concurrency.
//
// MTProto already multiplexes over one TCP connection and opening N sockets to
// the same DC risks AUTH_KEY_DUPLICATED, so there is exactly one sender.
import { ChunkRateLimiter } from '../chunk-rate-limiter';
import type { RateLimitPriority } from '../chunk-rate-limiter';
import { ByteTokenBucket } from '../byte-token-bucket';
import type { TgSender } from './protocol';
import {
  raceCancel,
  raceTimeout,
  type CancellationCheck,
} from '../cancel';
import {
  UPLOAD_CONCURRENCY,
  UPLOAD_PART_SIZE,
  UPLOAD_MIN_INTERVAL_MS,
  UPLOAD_START_INTERVAL_MS,
  UPLOAD_MAX_INTERVAL_MS,
  UPLOAD_FLOOD_INTERVAL_MS,
  UPLOAD_FLOOD_MARGIN_MS,
  UPLOAD_JITTER_MS,
  UPLOAD_FLOOD_COOLDOWN_MS,
} from './protocol';

/** Minimal client surface needed to resolve the upload sender. */
export interface SenderProvider {
  getSender(dcId?: number): Promise<TgSender>;
}

export interface MediaDcPoolOptions {
  client: SenderProvider;
  /** Target upload DC. Falsy => main session DC. */
  dcId?: number | null;
  /** Current session DC. When equal to `dcId`, isolation is unavailable. */
  mainDcId?: number | null;
  /** Logical concurrency over the single sender. Default {@link UPLOAD_CONCURRENCY}. */
  lanes?: number;
  /** Piso do intervalo entre inícios (ms). */
  minIntervalMs?: number;
  /** Intervalo inicial adaptativo (ms). */
  startIntervalMs?: number;
  /** Teto do intervalo adaptativo (ms). */
  maxIntervalMs?: number;
  /** Intervalo imposto logo após flood (ms). */
  floodIntervalMs?: number;
  /** Margem somada ao `retry_after` na pausa global (ms). */
  floodMarginMs?: number;
  /** Jitter anti-rajada (ms). */
  jitterMs?: number;
  /** Regime conservador (1 worker) após flood (ms). */
  cooldownMs?: number;
  /** Fator multiplicativo do intervalo em cada flood. */
  increaseFactor?: number;
  /** Fator de recuo do intervalo por sequência limpa. */
  decayFactor?: number;
  /** Envios limpos necessários para cada recuo. */
  decayEvery?: number;
  log?: (...args: unknown[]) => void;
  /** Injetável para testes determinísticos. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  uploadLimitKibPerSec?: number;
  byteBucket?: ByteTokenBucket;
  /** Bounds sender resolution (`getSender`) so a dead transport cannot hang pre-send waits. */
  resolveTimeoutMs?: number;
  /** Optional transport-level reconnect invoked when the sender is invalidated. */
  reconnect?: () => Promise<unknown> | unknown;
}

/** Opaque handle returned by {@link MediaDcConnectionPool.acquire}. */
export interface PoolLane {
  readonly index: number;
}

export interface LaneStats {
  index: number;
  inFlight: number;
  floods: number;
  pausedRemainingMs: number;
}

export interface MediaDcPoolStats {
  isolated: boolean;
  resolved: boolean;
  laneCount: number;
  totalInFlight: number;
  intervalMs: number;
  concurrency: number;
  floods: number;
  lanes: LaneStats[];
}

interface LaneState extends PoolLane {
  inFlight: number;
}

/**
 * Least-busy lane scheduler over a single upload sender, backed by ONE shared
 * adaptive rate gate.
 *
 * - `acquire()` reserves the least-busy lane, waits the global cadence/pause,
 *   and returns a handle; `release(lane)` frees it.
 * - `notifyFlood()` pauses the WHOLE gate for `retry_after` + margin and raises
 *   the interval (AIMD). `notifySuccess()` slowly lowers it again.
 */
export class MediaDcConnectionPool {
  private readonly _client: SenderProvider;
  private readonly _dcId: number | null;
  private readonly _mainDcId: number | null;
  private readonly _lanes: LaneState[];
  private readonly _gate: ChunkRateLimiter;
  private readonly _options: MediaDcPoolOptions;
  private readonly _log: (...args: unknown[]) => void;
  private _sender: TgSender | null = null;
  private _isolated = false;
  private _resolution: Promise<TgSender> | null = null;
  private _generation = 0;
  private _invalidation: Promise<void> | null = null;

  constructor(options: MediaDcPoolOptions) {
    this._options = options;
    this._client = options.client;
    this._dcId = options.dcId ?? null;
    this._mainDcId = options.mainDcId ?? null;
    this._log = options.log || (() => {});
    const laneCount = Math.max(1, options.lanes ?? UPLOAD_CONCURRENCY);
    this._lanes = Array.from({ length: laneCount }, (_, index) => ({ index, inFlight: 0 }));
    this._gate = new ChunkRateLimiter({
      maxConcurrency: laneCount,
      minIntervalMs: options.minIntervalMs ?? UPLOAD_MIN_INTERVAL_MS,
      startIntervalMs: options.startIntervalMs ?? UPLOAD_START_INTERVAL_MS,
      maxIntervalMs: options.maxIntervalMs ?? UPLOAD_MAX_INTERVAL_MS,
      floodIntervalMs: options.floodIntervalMs ?? UPLOAD_FLOOD_INTERVAL_MS,
      floodMarginMs: options.floodMarginMs ?? UPLOAD_FLOOD_MARGIN_MS,
      jitterMs: options.jitterMs ?? UPLOAD_JITTER_MS,
      cooldownMs: options.cooldownMs ?? UPLOAD_FLOOD_COOLDOWN_MS,
      increaseFactor: options.increaseFactor,
      decayFactor: options.decayFactor,
      decayEvery: options.decayEvery,
      now: options.now,
      sleep: options.sleep,
      byteBucket: options.byteBucket ?? new ByteTokenBucket({
        limitKibPerSec: options.uploadLimitKibPerSec ?? 0,
        now: options.now,
        sleep: options.sleep,
      }),
      defaultChunkBytes: UPLOAD_PART_SIZE,
    });
  }

  setUploadLimitKibPerSec(limitKibPerSec: number): void {
    this._gate.setByteLimitKibPerSec(limitKibPerSec);
  }

  get laneCount(): number {
    return this._lanes.length;
  }

  get isolated(): boolean {
    return this._isolated;
  }

  /** Resolves the upload sender once, logging whether DC isolation is available. */
  async sender(isCancelled?: CancellationCheck): Promise<TgSender> {
    return this._ensureReady(isCancelled);
  }

  isConnected(): boolean {
    if (!this._sender) return false;
    if (typeof this._sender.isConnected !== 'function') return false;
    return this._sender.isConnected();
  }

  /** Remaining global flood pause in milliseconds. */
  pausedRemainingMs(): number {
    return this._gate.pausedRemainingMs();
  }

  /** Reserva a lane menos ocupada e espera a cadência/pausa global. */
  async acquire(bytes?: number, isCancelled?: CancellationCheck, priority: RateLimitPriority = 'normal'): Promise<PoolLane> {
    await this._ensureReady(isCancelled);
    const lane = this._pickLane();
    lane.inFlight += 1;
    try {
      await this._gate.enter(bytes, isCancelled, priority);
    } catch (error) {
      lane.inFlight -= 1;
      throw error;
    }
    return lane;
  }

  release(lane: PoolLane): void {
    const state = this._lanes[lane.index];
    if (!state) return;
    state.inFlight = Math.max(0, state.inFlight - 1);
    this._gate.leave();
  }

  /**
   * Passa uma operação inteira (ex.: `messages.sendMedia`) pelo mesmo gate.
   * Não resolve o sender do upload: o gate é independente de conexão e
   * `sendFile` roda no client, não no sender.
   */
  async run<T>(
    task: () => Promise<T>,
    bytes?: number,
    isCancelled?: CancellationCheck,
    priority: RateLimitPriority = 'normal',
  ): Promise<T> {
    return this._gate.run(task, bytes, isCancelled, priority);
  }

  /**
   * Discards the cached sender after a transport timeout so the next call
   * resolves/reconnects a fresh one instead of reusing a dead sender forever.
   * Bumps the generation so a slow resolution started before the invalidation
   * can never commit a stale sender, and bounds reconnect/disconnect.
   */
  async invalidateSender(isCancelled?: CancellationCheck, timeoutMs?: number): Promise<void> {
    this._generation += 1;
    const oldSender = this._sender as (TgSender & { disconnect?: () => Promise<unknown> | unknown }) | null;
    this._sender = null;
    this._resolution = null;
    const limit = timeoutMs ?? this._options.resolveTimeoutMs ?? 0;
    if (!this._invalidation) {
      const pending = this._disposeSender(oldSender, limit);
      this._invalidation = pending;
      void pending.finally(() => {
        if (this._invalidation === pending) this._invalidation = null;
      });
    }
    await raceCancel(this._invalidation, isCancelled);
  }

  private async _disposeSender(
    oldSender: (TgSender & { disconnect?: () => Promise<unknown> | unknown }) | null,
    timeoutMs: number,
  ): Promise<void> {
    if (this._options.reconnect) {
      try {
        await raceTimeout(Promise.resolve().then(() => this._options.reconnect!()), timeoutMs, 'reconectar sender de upload');
      } catch (error) {
        this._log(`Upload: falha ao reconectar sender: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (!oldSender || typeof oldSender.disconnect !== 'function') return;
    try {
      await raceTimeout(Promise.resolve().then(() => oldSender.disconnect!()), timeoutMs, 'desconectar sender de upload');
    } catch {
      // Discarding a dead sender is best-effort.
    }
  }

  /** Pausa o gate INTEIRO por `seconds` (o flood é por conta, não por lane). */
  notifyFlood(seconds = 0): void {
    this._gate.notifyFlood(seconds);
    const s = this._gate.stats();
    this._log(`FLOOD_WAIT detectado: pausando envios por ~${Math.round(s.pausedRemainingMs / 1000)}s e reduzindo a taxa (intervalo ${Math.round(s.intervalMs)}ms, ${s.concurrency}x).`);
  }

  /** Registra um envio limpo para o gate recuar o intervalo devagar. */
  notifySuccess(): void {
    this._gate.notifySuccess();
  }

  /** Creates a sibling pool with the same AIMD tuning for another sender (e.g. a bot). */
  createSibling(client: SenderProvider, lanes?: number): MediaDcConnectionPool {
    return new MediaDcConnectionPool({
      ...this._options,
      client,
      dcId: null,
      mainDcId: null,
      lanes: lanes ?? this._lanes.length,
    });
  }

  stats(): MediaDcPoolStats {
    const g = this._gate.stats();
    return {
      isolated: this._isolated,
      resolved: !!this._sender,
      laneCount: this._lanes.length,
      totalInFlight: this._lanes.reduce((sum, lane) => sum + lane.inFlight, 0),
      intervalMs: g.intervalMs,
      concurrency: g.concurrency,
      floods: g.floods,
      lanes: this._lanes.map((lane) => ({
        index: lane.index,
        inFlight: lane.inFlight,
        floods: g.floods,
        pausedRemainingMs: g.pausedRemainingMs,
      })),
    };
  }

  private _pickLane(): LaneState {
    let best = this._lanes[0];
    for (const lane of this._lanes) {
      if (lane.inFlight < best.inFlight) best = lane;
    }
    return best;
  }

  private _ensureReady(isCancelled?: CancellationCheck): Promise<TgSender> {
    this._dropDisconnectedSender();
    if (!this._resolution) this._resolution = this._resolve();
    return raceCancel(this._resolution, isCancelled);
  }

  private _dropDisconnectedSender(): void {
    if (!this._sender) return;
    if (typeof this._sender.isConnected !== 'function') return;
    if (this._sender.isConnected()) return;
    this._sender = null;
    this._resolution = null;
    this._generation += 1;
  }

  private _resolve(): Promise<TgSender> {
    const generation = this._generation;
    const dedicated = !!this._dcId && this._dcId !== this._mainDcId;
    this._isolated = dedicated;
    const pending = dedicated
      ? this._client.getSender(this._dcId as number)
      : this._client.getSender();
    const bounded = raceTimeout(Promise.resolve(pending), this._options.resolveTimeoutMs ?? 0, 'resolver sender de upload');
    return bounded
      .then((sender) => this._commitResolution(generation, sender, dedicated))
      .catch((error) => {
        if (generation === this._generation) this._resolution = null;
        throw error;
      });
  }

  private async _commitResolution(
    generation: number,
    sender: TgSender | null | undefined,
    dedicated: boolean,
  ): Promise<TgSender> {
    if (generation !== this._generation) {
      this._discardStaleSender(sender);
      return this._ensureReady();
    }
    if (!sender) {
      throw Object.assign(new Error('ETIMEDOUT: upload sender indisponivel (disconnected)'), {
        code: 'ETIMEDOUT',
        isTransportTimeout: true,
      });
    }
    this._sender = sender;
    this._log(dedicated
      ? `Upload: sender dedicado no DC${this._dcId} (isolado de messages.sendMedia).`
      : 'Upload: isolamento de DC indisponível (mesmo DC da sessão); usando o sender principal multiplexado.');
    return sender;
  }

  private _discardStaleSender(sender: unknown): void {
    const stale = sender as (TgSender & { disconnect?: () => Promise<unknown> | unknown }) | null;
    if (!stale || typeof stale.disconnect !== 'function') return;
    void Promise.resolve().then(() => stale.disconnect!()).catch(() => {});
  }
}
