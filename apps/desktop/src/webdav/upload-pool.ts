// Concurrency gate for in-flight uploads (pause/resume excess slots on live limit changes).
import type { IsCancelledFn, UploadSlot } from './types';

export function clampMaxUploads(val: unknown): number {
  if (val === undefined || val === null || val === '') return 4;
  const parsed = Math.trunc(Number(val));
  if (!Number.isFinite(parsed)) return 4;
  return Math.max(1, Math.min(10, parsed));
}

function createUploadSlot(): UploadSlot {
  let limitPaused = false;
  let manualPaused = false;
  const syncState = (): void => {
    const paused = limitPaused || manualPaused;
    slot.paused = paused;
    slot.manualPaused = manualPaused;
    if (slot.tracker) {
      slot.tracker.paused = paused;
      slot.tracker.manualPaused = manualPaused;
      if (paused) slot.tracker.speedBps = 0;
    }
    if (!paused) {
      const list = slot._resumeResolvers.splice(0);
      for (const fn of list) fn();
    }
  };
  const slot: UploadSlot = {
    paused: false,
    manualPaused: false,
    tracker: null,
    _resumeResolvers: [],
    resume() {
      limitPaused = false;
      syncState();
    },
    pause() {
      limitPaused = true;
      syncState();
    },
    setManualPause(paused: boolean) {
      const next = !!paused;
      const changed = manualPaused !== next;
      manualPaused = next;
      syncState();
      return changed;
    },
    waitIfPaused(isCancelled) {
      if (!slot.paused || (isCancelled && isCancelled())) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        let offCancel: (() => void) | null = null;
        const finish = (): void => {
          if (done) return;
          done = true;
          if (offCancel) offCancel();
          resolve();
        };
        slot._resumeResolvers.push(finish);
        if (isCancelled && typeof isCancelled.onCancel === 'function') {
          offCancel = isCancelled.onCancel(finish);
        }
      });
    },
  };
  return slot;
}

export class UploadPool {
  maxUploads: number;
  private _slots: UploadSlot[];
  private _queue: Array<(slot: UploadSlot) => void>;
  private _onActivity: () => void;

  constructor(maxUploads: number, onActivity: () => void) {
    this.maxUploads = maxUploads;
    this._slots = [];
    this._queue = [];
    this._onActivity = onActivity;
  }

  get activeCount(): number {
    return this._slots.length;
  }

  /** Pending acquire resolvers (backward-compatible queue view). */
  get queue(): Array<(slot: UploadSlot) => void> {
    return this._queue;
  }

  setLimit(n: number): number {
    this.maxUploads = n;
    this._rebalance();
    this._drain();
    return this.maxUploads;
  }

  acquire(): Promise<UploadSlot> {
    if (this._slots.length < this.maxUploads) {
      const slot = createUploadSlot();
      this._slots.push(slot);
      return Promise.resolve(slot);
    }
    return new Promise((resolve) => this._queue.push(resolve));
  }

  release(slot: UploadSlot): void {
    const idx = this._slots.indexOf(slot);
    if (idx !== -1) this._slots.splice(idx, 1);
    if (slot) {
      slot.setManualPause(false);
      slot.resume();
    }
    this._rebalance();
    this._drain();
  }

  private _rebalance(): void {
    let changed = false;
    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i];
      const shouldPause = i >= this.maxUploads;
      const wasPaused = slot.paused;
      if (shouldPause) slot.pause();
      else slot.resume();
      if (slot.paused !== wasPaused) changed = true;
    }
    if (changed) this._onActivity();
  }

  private _drain(): void {
    while (this._slots.length < this.maxUploads && this._queue.length > 0) {
      const slot = createUploadSlot();
      this._slots.push(slot);
      const next = this._queue.shift()!;
      next(slot);
    }
  }
}