'use strict';
// Debounce + max-wait + single-flight scheduler for index sync flushes.

export interface IndexSyncSchedulerOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  maxPending?: number;
  onFlush: () => Promise<unknown>;
  onError?: (err: unknown) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface IndexSyncSchedulerStats {
  flushes: number;
  coalesced: number;
  forced: number;
  pending: number;
  dirty: boolean;
  running: boolean;
}

export class IndexSyncScheduler {
  private readonly _debounceMs: number;
  private readonly _maxWaitMs: number;
  private readonly _maxPending: number;
  private readonly _onFlush: () => Promise<unknown>;
  private readonly _onError: (err: unknown) => void;
  private readonly _now: () => number;
  private readonly _setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly _clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _pending = 0;
  private _firstPendingAt: number | null = null;
  private _dirty = false;
  private _running = false;
  private _flushes = 0;
  private _coalesced = 0;
  private _forced = 0;

  constructor(options: IndexSyncSchedulerOptions) {
    this._debounceMs = options.debounceMs ?? 30000;
    this._maxWaitMs = options.maxWaitMs ?? 120000;
    this._maxPending = options.maxPending ?? 25;
    this._onFlush = options.onFlush;
    this._onError = options.onError ?? (() => {});
    this._now = options.now ?? Date.now;
    this._setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  /** Producer: signals that the local index changed. */
  markDirty(): void {
    this._pending += 1;
    this._coalesced += 1;
    if (this._firstPendingAt === null) this._firstPendingAt = this._now();
    if (this._running) {
      this._dirty = true;
      return;
    }
    if (this._pending >= this._maxPending) {
      this._forced += 1;
      this._flushNow();
      return;
    }
    this._schedule();
  }

  /** Forces an immediate flush of the pending state. */
  flushNow(): void {
    this._flushNow();
  }

  stop(): void {
    this._clearScheduled();
    this._pending = 0;
    this._firstPendingAt = null;
    this._dirty = false;
  }

  stats(): IndexSyncSchedulerStats {
    return {
      flushes: this._flushes,
      coalesced: this._coalesced - this._flushes,
      forced: this._forced,
      pending: this._pending,
      dirty: this._dirty,
      running: this._running,
    };
  }

  private _schedule(): void {
    this._clearScheduled();
    const now = this._now();
    const maxWaitAt = (this._firstPendingAt ?? now) + this._maxWaitMs;
    const delay = Math.max(0, Math.min(this._debounceMs, maxWaitAt - now));
    this._timer = this._setTimer(() => this._flush(), delay);
  }

  private _flushNow(): void {
    this._clearScheduled();
    void this._flush();
  }

  private async _flush(): Promise<void> {
    if (this._running) {
      this._dirty = true;
      return;
    }
    this._begin();
    try {
      await this._onFlush();
      this._flushes += 1;
    } catch (err) {
      this._onError(err);
    } finally {
      this._end();
    }
    if (this._dirty) await this._flushAgain();
  }

  private async _flushAgain(): Promise<void> {
    this._dirty = false;
    await this._flush();
  }

  private _begin(): void {
    this._running = true;
    this._timer = null;
    this._pending = 0;
    this._firstPendingAt = null;
  }

  private _end(): void {
    this._running = false;
  }

  private _clearScheduled(): void {
    if (this._timer === null) return;
    this._clearTimer(this._timer);
    this._timer = null;
  }
}
