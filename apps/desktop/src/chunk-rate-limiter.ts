'use strict';
// AIMD rate limiter for Telegram chunk uploads: concurrency gate + cadence,
// flood-aware backoff (interval doubles, whole gate pauses) and slow decay.

import type { ByteTokenBucket } from './byte-token-bucket';
import {
  abortUploadError,
  isCancelledNow,
  onCancelled,
  raceCancel,
  sleepCancelable,
  type CancellationCheck,
} from './cancel';

export interface ChunkRateLimiterOptions {
  maxConcurrency?: number;
  minIntervalMs?: number;
  startIntervalMs?: number;
  maxIntervalMs?: number;
  floodIntervalMs?: number;
  floodMarginMs?: number;
  jitterMs?: number;
  cooldownMs?: number;
  increaseFactor?: number;
  decayFactor?: number;
  decayEvery?: number;
  /** Clean successful parts required before restoring concurrency after a flood. */
  recoverySuccesses?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  byteBucket?: ByteTokenBucket;
  defaultChunkBytes?: number;
}

export type RateLimitPriority = 'high' | 'normal';

export interface ChunkRateLimiterStats {
  active: number;
  waiters: number;
  highWaiters: number;
  normalWaiters: number;
  concurrency: number;
  intervalMs: number;
  floods: number;
  floodWaitMs: number;
  penaltyRemainingMs: number;
  pausedRemainingMs: number;
  streak: number;
  recoverySuccesses: number;
  recoverySuccessesRequired: number;
}

const HIGH_PRIORITY_BURST_RATIO = 4;

export class ChunkRateLimiter {
  private _maxConcurrency: number;
  private readonly _minIntervalMs: number;
  private readonly _maxIntervalMs: number;
  private readonly _floodIntervalMs: number;
  private readonly _floodMarginMs: number;
  private readonly _jitterMs: number;
  private readonly _cooldownMs: number;
  private readonly _increaseFactor: number;
  private readonly _decayFactor: number;
  private readonly _decayEvery: number;
  private readonly _recoverySuccessesRequired: number;
  private _recoveryMode = false;
  private _recoverySuccesses = 0;
  private readonly _now: () => number;
  private readonly _sleep: (ms: number) => Promise<unknown>;
  private readonly _customSleep: boolean;
  private readonly _byteBucket: ByteTokenBucket | null;
  private readonly _defaultChunkBytes: number;
  private _active = 0;
  private _nextSlotAt = 0;
  private _pausedUntil = 0;
  private _penaltyUntil = 0;
  private _floods = 0;
  private _floodWaitMs = 0;
  private _streak = 0;
  private _intervalMs: number;
  private _highDispatchedStreak = 0;
  private readonly _highWaiters: Array<() => void> = [];
  private readonly _normalWaiters: Array<() => void> = [];

  constructor(options: ChunkRateLimiterOptions = {}) {
    this._maxConcurrency = Math.max(1, options.maxConcurrency ?? 2);
    this._minIntervalMs = Math.max(0, options.minIntervalMs ?? 170);
    this._floodIntervalMs = Math.max(this._minIntervalMs, options.floodIntervalMs ?? 1500);
    // The ceiling can never sit below the flood interval, otherwise the post-flood
    // pause would be undone by a maxInterval smaller than floodInterval.
    this._maxIntervalMs = Math.max(this._minIntervalMs, this._floodIntervalMs, options.maxIntervalMs ?? 8000);
    const start = options.startIntervalMs ?? this._minIntervalMs;
    this._intervalMs = Math.min(this._maxIntervalMs, Math.max(this._minIntervalMs, start));
    this._floodMarginMs = options.floodMarginMs ?? 2000;
    this._jitterMs = Math.max(0, options.jitterMs ?? 0);
    this._cooldownMs = Math.max(0, options.cooldownMs ?? 30000);
    this._increaseFactor = Math.max(1, options.increaseFactor ?? 2);
    this._decayFactor = Math.min(1, Math.max(0.5, options.decayFactor ?? 0.85));
    this._decayEvery = Math.max(1, options.decayEvery ?? 12);
    this._recoverySuccessesRequired = Math.max(1, Math.floor(options.recoverySuccesses ?? 24));
    this._now = options.now ?? Date.now;
    this._customSleep = typeof options.sleep === 'function';
    this._sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this._byteBucket = options.byteBucket ?? null;
    this._defaultChunkBytes = Math.max(0, options.defaultChunkBytes ?? 0);
  }

  get byteBucket(): ByteTokenBucket | null {
    return this._byteBucket;
  }

  setByteLimitKibPerSec(limitKibPerSec: number): void {
    this._byteBucket?.setLimitKibPerSec(limitKibPerSec);
  }

  /** Updates the global concurrency budget without interrupting active chunks. */
  setMaxConcurrency(maxConcurrency: number): void {
    const value = Number(maxConcurrency);
    if (!Number.isFinite(value)) return;
    this._maxConcurrency = Math.max(1, Math.min(100, Math.floor(value)));
    const available = Math.max(0, this._limitNow() - this._active);
    const waiting = this._highWaiters.length + this._normalWaiters.length;
    for (let i = 0; i < Math.min(available, waiting); i += 1) this._wakeNext();
  }

  get currentConcurrency(): number {
    return this._limitNow();
  }

  get currentIntervalMs(): number {
    return this._intervalMs;
  }

  /** Runs `task` respecting concurrency, cadence, priority, and optional byte budget. */
  async run<T>(
    task: () => Promise<T>,
    bytes?: number,
    isCancelled?: CancellationCheck,
    priority: RateLimitPriority = 'normal',
  ): Promise<T> {
    await this.enter(bytes, isCancelled, priority);
    try {
      return await task();
    } finally {
      this.leave();
    }
  }

  /** Reserves a slot and waits out cadence/pause/byte-budget. Pair with {@link leave}. */
  async enter(
    bytes?: number,
    isCancelled?: CancellationCheck,
    priority: RateLimitPriority = 'normal',
  ): Promise<void> {
    await this._acquire(isCancelled, priority);
    try {
      await this._pace(bytes, isCancelled);
    } catch (error) {
      this._release();
      throw error;
    }
  }

  /** Remaining global flood pause in milliseconds. */
  pausedRemainingMs(): number {
    return Math.max(0, this._pausedUntil - this._now());
  }

  /** Releases a slot reserved by {@link enter}. */
  leave(): void {
    this._release();
  }

  /** Records a `FLOOD_WAIT`: pauses the whole gate and scales the interval once per flood window. */
  notifyFlood(seconds = 0): void {
    const now = this._now();
    const waitMs = Math.max(0, seconds) * 1000;
    this._floods += 1;
    this._floodWaitMs += waitMs;
    this._streak = 0;
    // A flood arriving while already in penalty belongs to the same concurrent
    // burst. Do not re-multiply the interval or reset recoverySuccesses in a
    // cascade — only extend pause/penalty if the new wait is longer.
    const fresh = now >= this._penaltyUntil;
    if (fresh) {
      this._recoveryMode = true;
      this._recoverySuccesses = 0;
      const floodFloor = Math.max(this._floodIntervalMs, this._intervalMs * this._increaseFactor);
      this._intervalMs = Math.min(this._maxIntervalMs, floodFloor);
    }
    this._penaltyUntil = Math.max(this._penaltyUntil, now + Math.max(this._cooldownMs, waitMs + this._floodMarginMs));
    this._pausedUntil = Math.max(this._pausedUntil, now + waitMs + this._floodMarginMs + this._jitter());
    this._nextSlotAt = Math.max(this._nextSlotAt, this._pausedUntil);
  }

  /** Completed send without flood: slowly step back toward the sustainable rate. */
  notifySuccess(): void {
    if (this._recoveryMode) {
      this._recoverySuccesses += 1;
      if (this._recoverySuccesses < this._recoverySuccessesRequired) return;
      this._recoveryMode = false;
      this._recoverySuccesses = 0;
      this._streak = 0;
      return;
    }
    this._streak += 1;
    if (this._streak < this._decayEvery) return;
    this._streak = 0;
    this._intervalMs = Math.max(this._minIntervalMs, this._intervalMs * this._decayFactor);
  }

  stats(): ChunkRateLimiterStats {
    return {
      active: this._active,
      waiters: this._highWaiters.length + this._normalWaiters.length,
      highWaiters: this._highWaiters.length,
      normalWaiters: this._normalWaiters.length,
      concurrency: this._limitNow(),
      intervalMs: this._intervalMs,
      floods: this._floods,
      floodWaitMs: this._floodWaitMs,
      penaltyRemainingMs: Math.max(0, this._penaltyUntil - this._now()),
      pausedRemainingMs: Math.max(0, this._pausedUntil - this._now()),
      streak: this._streak,
      recoverySuccesses: this._recoverySuccesses,
      recoverySuccessesRequired: this._recoverySuccessesRequired,
    };
  }

  private async _acquire(isCancelled?: CancellationCheck, priority: RateLimitPriority = 'normal'): Promise<void> {
    for (;;) {
      if (isCancelledNow(isCancelled)) throw abortUploadError();
      if (this._active < this._limitNow()) break;
      await this._waitForSlot(isCancelled, priority);
      if (isCancelledNow(isCancelled)) {
        this._wakeNext();
        throw abortUploadError();
      }
    }
    this._active += 1;
  }

  private _waitForSlot(isCancelled?: CancellationCheck, priority: RateLimitPriority = 'normal'): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let dispose = (): void => {};
      const queue = priority === 'high' ? this._highWaiters : this._normalWaiters;
      const waiter = (): void => {
        if (settled) return;
        settled = true;
        dispose();
        resolve();
      };
      const cancelListener = (): void => {
        if (settled) return;
        settled = true;
        dispose();
        this._removeWaiter(queue, waiter);
        reject(abortUploadError());
      };
      queue.push(waiter);
      if (typeof isCancelled === 'function') {
        dispose = onCancelled(isCancelled, cancelListener);
        if (isCancelledNow(isCancelled)) cancelListener();
      }
    });
  }

  private _removeWaiter(queue: Array<() => void>, waiter: () => void): void {
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
  }

  private _wakeNext(): void {
    const shouldYieldNormal = this._highDispatchedStreak >= HIGH_PRIORITY_BURST_RATIO && this._normalWaiters.length > 0;
    if (this._highWaiters.length > 0 && !shouldYieldNormal) {
      this._highDispatchedStreak += 1;
      const nextHigh = this._highWaiters.shift();
      if (nextHigh) nextHigh();
      return;
    }
    if (this._normalWaiters.length > 0) {
      this._highDispatchedStreak = 0;
      const nextNormal = this._normalWaiters.shift();
      if (nextNormal) nextNormal();
      return;
    }
    if (this._highWaiters.length > 0) {
      this._highDispatchedStreak += 1;
      const nextHigh = this._highWaiters.shift();
      if (nextHigh) nextHigh();
    }
  }

  private _release(): void {
    this._active = Math.max(0, this._active - 1);
    this._wakeNext();
  }

  private async _pace(bytes?: number, isCancelled?: CancellationCheck): Promise<void> {
    this._throwIfCancelled(isCancelled);
    const now = this._now();
    const at = Math.max(now, this._nextSlotAt, this._pausedUntil);
    this._nextSlotAt = at + this._intervalMs + this._jitter();
    const wait = at - now;
    if (wait > 0) await this._sleepWait(wait, isCancelled);
    this._throwIfCancelled(isCancelled);
    if (this._byteBucket) {
      await this._byteBucket.consume(bytes ?? this._defaultChunkBytes, isCancelled);
    }
  }

  private _throwIfCancelled(isCancelled?: CancellationCheck): void {
    if (isCancelledNow(isCancelled)) throw abortUploadError();
  }

  private async _sleepWait(ms: number, isCancelled?: CancellationCheck): Promise<void> {
    if (typeof isCancelled !== 'function') {
      await this._sleep(ms);
      return;
    }
    if (this._customSleep) {
      await raceCancel(Promise.resolve(this._sleep(ms)), isCancelled);
      return;
    }
    await sleepCancelable(ms, isCancelled);
  }

  private _limitNow(): number {
    return this._inPenalty() || this._recoveryMode ? 1 : this._maxConcurrency;
  }

  private _inPenalty(): boolean {
    return this._now() < this._penaltyUntil;
  }

  private _jitter(): number {
    return this._jitterMs > 0 ? Math.random() * this._jitterMs : 0;
  }
}
