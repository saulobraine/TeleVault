// Periodic progress-stream heartbeat for long internal PUT waits.
// Keeps the CfApi bridge idle timer alive while the server is parked in a
// queue, preparing, uploading slowly or waiting for a part retry, without
// emitting fake persisted-part acks. Only fires when no real frame was sent
// within the configured interval.

export const PROGRESS_HEARTBEAT_MS_DEFAULT = 15_000;

export function resolveProgressHeartbeatMs(candidate: unknown): number {
  const value = Math.floor(Number(candidate));
  if (!Number.isFinite(value) || value <= 0) return PROGRESS_HEARTBEAT_MS_DEFAULT;
  return value;
}

export interface ProgressHeartbeatOptions {
  intervalMs: number;
  /** Returns true only when a frame was actually written to the stream. */
  emit: (detail: string) => boolean;
  now?: () => number;
}

export class ProgressHeartbeat {
  private readonly _intervalMs: number;
  private readonly _emit: (detail: string) => boolean;
  private readonly _now: () => number;
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _lastFrameAt: number;
  private _detail = 'uploading';
  private _allowed = true;

  constructor(options: ProgressHeartbeatOptions) {
    this._intervalMs = options.intervalMs;
    this._emit = options.emit;
    this._now = options.now ?? Date.now;
    this._lastFrameAt = this._now();
  }

  start(detail?: string): void {
    this.setDetail(detail);
    if (this._timer) return;
    this._timer = setInterval(() => this._tick(), this._intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  setDetail(detail: string | undefined): void {
    if (!detail) return;
    this._detail = detail;
  }

  setAllowed(allowed: boolean): void {
    this._allowed = allowed;
  }

  markFrame(): void {
    this._lastFrameAt = this._now();
  }

  stop(): void {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  private _tick(): void {
    if (!this._allowed) return;
    const now = this._now();
    if (now - this._lastFrameAt < this._intervalMs) return;
    if (!this._emit(this._detail)) return;
    this._lastFrameAt = now;
  }
}
