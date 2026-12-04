'use strict';
// Global token bucket: ceiling on messages per second across distinct recipients.
// One responsibility only — global throughput.

export class TokenBucket {
  private readonly _rate: number;
  private readonly _now: () => number;
  private _tokens: number;
  private _last: number;

  constructor(rate: number, now: () => number) {
    this._rate = rate;
    this._now = now;
    this._tokens = rate;
    this._last = now();
  }

  /** Consumes a token if available; returns whether sending may proceed. */
  take(): boolean {
    this._refill();
    if (this._tokens < 1) return false;
    this._tokens -= 1;
    return true;
  }

  /** Milliseconds until the next token; 0 when one is already available. */
  waitMs(): number {
    this._refill();
    if (this._tokens >= 1) return 0;
    return Math.ceil(((1 - this._tokens) / this._rate) * 1000);
  }

  private _refill(): void {
    const now = this._now();
    const elapsed = Math.max(0, now - this._last);
    this._tokens = Math.min(this._rate, this._tokens + (elapsed / 1000) * this._rate);
    this._last = now;
  }
}
