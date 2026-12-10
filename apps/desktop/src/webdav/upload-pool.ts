// Concurrency gate for in-flight uploads (pause/resume excess slots on live limit changes).
import { clampTransfers } from '../tuning';
import type { IsCancelledFn, UploadSlot } from './types';

export function clampMaxUploads(val: unknown): number {
  return clampTransfers(val);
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
  private _waiters: Map<Promise<UploadSlot>, (slot: UploadSlot) => void>;
  private _onActivity: () => void;
  private _cryptoInFlight = 0;
  private _cryptoQueue: Array<() => void> = [];

  constructor(maxUploads: number, onActivity: () => void) {
    this.maxUploads = maxUploads;
    this._slots = [];
    this._queue = [];
    this._waiters = new Map();
    this._onActivity = onActivity;
  }

  /** Teto de cifrações simultâneas: o dobro do limite de transferências. */
  get cryptoLimit(): number {
    return Math.max(1, this.maxUploads * 2);
  }

  get cryptoInFlight(): number {
    return this._cryptoInFlight;
  }

  /**
   * License a encrypt before the upload slot exists, so a large pending queue
   * cannot encrypt everything at once and crowd out I/O. Never waits on an
   * upload slot: at most cryptoLimit (2x transfers) encrypt concurrently;
   * the rest queues here, not in crypto.
   */
  acquireCrypto(): Promise<() => void> {
    if (this._cryptoInFlight < this.cryptoLimit) {
      this._cryptoInFlight++;
      return Promise.resolve(() => this.releaseCrypto());
    }
    return new Promise((resolve) => {
      this._cryptoQueue.push(() => {
        this._cryptoInFlight++;
        resolve(() => this.releaseCrypto());
      });
    });
  }

  releaseCrypto(): void {
    if (this._cryptoInFlight > 0) this._cryptoInFlight--;
    while (this._cryptoInFlight < this.cryptoLimit && this._cryptoQueue.length > 0) {
      const grant = this._cryptoQueue.shift()!;
      grant();
    }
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
    let grantSlot: (slot: UploadSlot) => void = () => {};
    const waitingPromise = new Promise<UploadSlot>((resolve) => { grantSlot = resolve; });
    this._waiters.set(waitingPromise, grantSlot);
    this._queue.push(grantSlot);
    return waitingPromise;
  }

  /** Drops a queued acquire that will never run; false when it was already granted. */
  removeQueuedWaiter(waiter: Promise<UploadSlot>): boolean {
    const grantSlot = this._waiters.get(waiter);
    if (!grantSlot) return false;
    this._waiters.delete(waiter);
    const queueIndex = this._queue.indexOf(grantSlot);
    if (queueIndex < 0) return false;
    this._queue.splice(queueIndex, 1);
    return true;
  }

  release(slot: UploadSlot): void {
    const idx = this._slots.indexOf(slot);
    if (idx === -1) return; // already released: idempotent, never over-admit
    this._slots.splice(idx, 1);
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
      if (!shouldPause) slot.resume();
      if (slot.paused !== wasPaused) changed = true;
    }
    if (changed) this._onActivity();
  }

  private _drain(): void {
    while (this._slots.length < this.maxUploads && this._queue.length > 0) {
      const slot = createUploadSlot();
      this._slots.push(slot);
      const next = this._queue.shift()!;
      this._forgetWaiter(next);
      next(slot);
    }
  }

  private _forgetWaiter(grantSlot: (slot: UploadSlot) => void): void {
    for (const [waiter, grantedSlot] of this._waiters) {
      if (grantedSlot === grantSlot) {
        this._waiters.delete(waiter);
        return;
      }
    }
  }
}