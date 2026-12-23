'use strict';
import {
  abortUploadError,
  isCancelledNow,
  onCancelled,
  type CancellationCheck,
} from './cancel';

export interface ByteTokenBucketOptions {
  limitKibPerSec?: number;
  burstSeconds?: number;
  minBurstBytes?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * O(1) debt-based byte token bucket with hot-dynamic rate updates and controlled burst.
 * `limitKibPerSec <= 0` means unlimited.
 */
export class ByteTokenBucket {
  private _limitKibPerSec: number;
  private _bytesPerSec: number;
  private _burstBytes: number;
  private readonly _burstSeconds: number;
  private readonly _minBurstBytes: number;
  private readonly _now: () => number;
  private readonly _customSleep: ((ms: number) => Promise<unknown>) | null;
  private _tokens: number;
  private _lastRefillAt: number;
  private readonly _wakeWaiters = new Set<() => void>();

  constructor(options: ByteTokenBucketOptions = {}) {
    const burstSeconds = options.burstSeconds ?? 1;
    const minBurstBytes = options.minBurstBytes ?? 0;
    const limitKibPerSec = options.limitKibPerSec ?? 0;
    this._burstSeconds = Math.max(0.1, Number.isFinite(burstSeconds) ? burstSeconds : 1);
    this._minBurstBytes = Math.max(0, Number.isFinite(minBurstBytes) ? minBurstBytes : 0);
    this._now = options.now ?? Date.now;
    this._customSleep = options.sleep ?? null;
    this._limitKibPerSec = Math.max(0, Number.isFinite(limitKibPerSec) ? limitKibPerSec : 0);
    this._bytesPerSec = this._limitKibPerSec * 1024;
    this._burstBytes = this._computeBurstBytes(this._bytesPerSec);
    this._tokens = this._burstBytes;
    this._lastRefillAt = this._now();
  }

  get limitKibPerSec(): number {
    return this._limitKibPerSec;
  }

  get bytesPerSec(): number {
    return this._bytesPerSec;
  }

  /** Hot-updates the rate limit in KiB/s (0 = unlimited) without restarting transfers. */
  setLimitKibPerSec(limitKibPerSec: number): void {
    const nextKib = Math.max(0, Number.isFinite(limitKibPerSec) ? limitKibPerSec : 0);
    this._refill();
    const prevBytesPerSec = this._bytesPerSec;
    this._limitKibPerSec = nextKib;
    this._bytesPerSec = nextKib * 1024;
    this._burstBytes = this._computeBurstBytes(this._bytesPerSec);

    if (this._bytesPerSec <= 0) {
      this._tokens = 0;
      this._wakeAll();
      return;
    }

    if (this._tokens > this._burstBytes) {
      this._tokens = this._burstBytes;
    }

    if (this._bytesPerSec > prevBytesPerSec) {
      this._wakeAll();
    }
  }

  /** Consumes `bytes` from the bucket in O(1), sleeping if the bucket is in debt. */
  async consume(bytes: number, isCancelled?: CancellationCheck): Promise<void> {
    if (!Number.isFinite(bytes) || bytes <= 0 || this._bytesPerSec <= 0) return;
    if (isCancelledNow(isCancelled)) throw abortUploadError();

    this._refill();
    this._tokens -= bytes;
    if (this._tokens >= 0) return;

    const deficit = -this._tokens;
    const waitMs = Math.ceil((deficit / this._bytesPerSec) * 1000);
    if (waitMs <= 0) return;

    try {
      await this._sleepInterruptible(waitMs, isCancelled);
    } catch (error) {
      this._tokens = Math.min(this._burstBytes, this._tokens + bytes);
      throw error;
    }
  }

  private _computeBurstBytes(bytesPerSec: number): number {
    if (bytesPerSec <= 0) return 0;
    return Math.max(this._minBurstBytes, Math.round(bytesPerSec * this._burstSeconds));
  }

  private _refill(): void {
    const now = this._now();
    const elapsedMs = Math.max(0, now - this._lastRefillAt);
    this._lastRefillAt = now;
    if (this._bytesPerSec <= 0 || elapsedMs <= 0) return;
    const added = (elapsedMs / 1000) * this._bytesPerSec;
    this._tokens = Math.min(this._burstBytes, this._tokens + added);
  }

  private _wakeAll(): void {
    for (const wake of this._wakeWaiters) {
      wake();
    }
    this._wakeWaiters.clear();
  }

  private async _sleepInterruptible(ms: number, isCancelled?: CancellationCheck): Promise<void> {
    let woken = false;
    let wakeFn: (() => void) | null = null;
    const wakePromise = new Promise<void>((resolve) => {
      wakeFn = () => {
        woken = true;
        resolve();
      };
      this._wakeWaiters.add(wakeFn);
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const sleepPromise = this._customSleep
      ? this._customSleep(ms)
      : new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timer = null;
            resolve();
          }, ms);
        });

    let disposeCancel = (): void => {};
    let cancelPromise: Promise<void> | null = null;
    if (typeof isCancelled === 'function') {
      cancelPromise = new Promise<void>((_resolve, reject) => {
        disposeCancel = onCancelled(isCancelled, () => reject(abortUploadError()));
      });
      cancelPromise.catch(() => {});
      if (isCancelledNow(isCancelled)) disposeCancel();
    }

    try {
      if (isCancelledNow(isCancelled)) throw abortUploadError();
      const racers: Array<Promise<unknown>> = [sleepPromise, wakePromise];
      if (cancelPromise) racers.push(cancelPromise);
      await Promise.race(racers);
    } finally {
      disposeCancel();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (wakeFn && !woken) {
        this._wakeWaiters.delete(wakeFn);
      }
    }
  }
}
