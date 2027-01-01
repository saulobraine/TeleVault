// Concurrency gate for in-flight uploads (pause/resume excess slots on live limit changes).
import { clampTransfers } from '../tuning';
import type { IsCancelledFn, UploadSlot } from './types';

export function clampMaxUploads(val: unknown): number {
  return clampTransfers(val);
}

function cryptoAbortError(): Error {
  return Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
}

// ponytail: idempotent release so put.ts can call it from both the happy
// path (post-encryption) and the finally safety net without double-counting.
function idempotentCryptoRelease(pool: UploadPool): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pool.releaseCrypto();
  };
}

function createUploadSlot(): UploadSlot {
  let limitPaused = false;
  let manualPaused = false;
  const syncState = (): void => {
    const paused = limitPaused || manualPaused;
    slot.paused = paused;
    slot.manualPaused = manualPaused;
    if (slot.tracker) {
      const effectivePaused = paused || slot.tracker.connectivityPaused === true;
      slot.tracker.paused = effectivePaused;
      slot.tracker.manualPaused = manualPaused;
      if (effectivePaused) slot.tracker.speedBps = 0;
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
  /** Logs2 item 2: logger opcional de espera de fila (grant imediato não loga). */
  log?: (...args: unknown[]) => void;
  /** Limiar (ms) do aviso único de estacionado; default 30s. Sobrescrevível em teste. */
  parkedWarnMs = 30_000;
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

  private _queueDepth(): number {
    return this._cryptoQueue.length + this._pausedQueue.length + this._sendWaiters.length + this._queue.length;
  }

  private _armParkedWarn(startedAt: number, fila: number, kind: string): void {
    if (!this.log) return;
    const warnAfter = Math.max(1, this.parkedWarnMs);
    const timer = setTimeout(() => {
      this.log?.(`[pool] estacionado ${kind} waitMs=${Date.now() - startedAt} fila=${fila}`);
    }, warnAfter);
    if (typeof timer.unref === 'function') timer.unref();
    void startedAt;
  }

  /** Crypto license ceiling: 2x transfers (encrypt-only concurrency). */
  get cryptoLimit(): number {
    return Math.max(1, this.maxUploads * 2);
  }

  get cryptoInFlight(): number {
    return this._cryptoInFlight;
  }

  /**
   * Bounds concurrent encryption (phase 1) under queued PUTs. Cancellable:
   * on cancel the queued waiter is dropped (or a late grant is released), so
   * no ghost license is resurrected after release. Mirrors acquireUploadSlot.
   * ponytail: a license also reserves a future send turn (see _hasWindow):
   * granting by cryptoInFlight alone let a burst of fast encryptors all
   * finish, release, and park in the send queue (pausedCount >> bound).
   */
  private _hasWindow(): boolean {
    // Dual bound: at most cryptoLimit encrypting (phase-1 cap), and the
    // in-system set (encrypting + active slots + paused) within one send
    // wave of the window — so paused <= cryptoLimit whether slots hold
    // seats or encryptors run ahead. The release->park microtask race
    // (releaseCrypto drains before acquireSendSlot registers) is closed
    // by deferring _drainCrypto in releaseCrypto (see below).
    return this._cryptoInFlight < this.cryptoLimit
      && this._cryptoInFlight + this._slots.length + this._pausedQueue.length < this.cryptoLimit + this.maxUploads;
  }

  acquireCrypto(isCancelled?: { (): boolean; onCancel?: (fn: () => void) => () => void }): Promise<() => void> {
    if (isCancelled && isCancelled()) {
      return Promise.reject(cryptoAbortError());
    }
    if (this._hasWindow()) {
      this._cryptoInFlight++;
      return Promise.resolve(idempotentCryptoRelease(this));
    }
    const startedAt = Date.now();
    this._armParkedWarn(startedAt, this._queueDepth(), 'acquireCrypto');
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      let offCancel: (() => void) | null = null;
      const grant = (): void => {
        if (settled) return;
        settled = true;
        if (offCancel) offCancel();
        this._cryptoInFlight++;
        const waitMs = Date.now() - startedAt;
        if (waitMs > 0) this.log?.(`[pool] acquireCrypto grant waitMs=${waitMs} fila=${this._queueDepth()}`);
        resolve(idempotentCryptoRelease(this));
      };
      if (isCancelled && typeof isCancelled.onCancel === 'function') {
        offCancel = isCancelled.onCancel(() => {
          if (settled) return;
          settled = true;
          const idx = this._cryptoQueue.indexOf(grant);
          if (idx >= 0) this._cryptoQueue.splice(idx, 1);
          reject(cryptoAbortError());
        });
      }
      this._cryptoQueue.push(grant);
    });
  }

  releaseCrypto(): void {
    if (this._cryptoInFlight > 0) this._cryptoInFlight--;
    // Defer to a microtask: the releasing PUT parks into _pausedQueue in
    // the continuation right after this call (put.ts releaseCryptoOnce ->
    // acquireSendSlot). Draining synchronously here would grant the next
    // license before that park registers, leaking one window seat per
    // cycle (pausedCount = cryptoLimit+1 under burst). setLimit and
    // _drainPaused still drain synchronously (no park pending there).
    queueMicrotask(() => this._drainCrypto());
  }

  /** Pending acquire resolvers (backward-compatible queue view). */
  get queue(): Array<(slot: UploadSlot) => void> {
    return this._queue;
  }

  setLimit(n: number): number {
    this.maxUploads = n;
    this._rebalance();
    this._drain();
    this._drainCrypto();
    this._drainPaused();
    return this.maxUploads;
  }

  /** Active upload slots (send concurrency in flight). */
  get activeCount(): number {
    return this._slots.length;
  }

  /**
   * FIFO send-admission waiters holding encrypted parts (paused queue).
   * Invariant: pausedCount <= cryptoLimit, by composition of two gates:
   * primary (_hasWindow, Quill) — a crypto license also reserves a future
   * send turn, so burst encryptors cannot all park; safety net (below) —
   * acquireSendSlot re-checks the bound at park time and parks overflow in
   * _sendWaiters, covering any path that reaches send admission without a
   * reserved window (legacy fakes, direct pool callers). Waiters beyond the
   * window stay in the crypto queue lightly (no I/O; arrival-bounded by the
   * producer cap: CfApi lifecycle / IPC workers).
   */
  private _pausedQueue: Array<{ grant: (slot: UploadSlot) => void; isCancelled?: () => boolean }> = [];

  get pausedCount(): number {
    return this._pausedQueue.length;
  }

  /**
   * Send admission AFTER encryption (P0 redesign): if active send slots are
   * below the live limit, grant a slot immediately (exactly 1x); otherwise
   * park FIFO as a visible paused queue — no slot, no crypto license held.
   * Wakes on release()/setLimit() increase. Cancellable via removePaused().
   */
  async acquireSendSlot(isCancelled?: IsCancelledFn): Promise<UploadSlot> {
    const startedAt = Date.now();
    if (this._slots.length < this.maxUploads && this._pausedQueue.length === 0 && this._sendWaiters.length === 0) {
      const slot = createUploadSlot();
      this._slots.push(slot);
      return slot;
    }
    this._armParkedWarn(startedAt, this._queueDepth(), 'acquireSendSlot');
    // Safety net (composition): with _hasWindow reserving the send turn at
    // license time this waits rarely; it closes the bound at park time for
    // any admission path that did not reserve a window. Overflow waits FIFO
    // in _sendWaiters (light, no slot/license held) until a parked place
    // frees in _drainPaused/removePaused.
    if (this._pausedQueue.length >= this.cryptoLimit || this._sendWaiters.length > 0) {
      await this._waitForParkPlace(isCancelled);
      if (this._slots.length < this.maxUploads && this._pausedQueue.length === 0) {
        const slot = createUploadSlot();
        this._slots.push(slot);
        const waitMs = Date.now() - startedAt;
        if (waitMs > 0) this.log?.(`[pool] acquireSendSlot grant waitMs=${waitMs} fila=${this._queueDepth()}`);
        return slot;
      }
    }
    return new Promise<UploadSlot>((resolve, reject) => {
      const entry = { grant: (slot: UploadSlot) => { const w = Date.now() - startedAt; if (w > 0) this.log?.(`[pool] acquireSendSlot grant waitMs=${w} fila=${this._queueDepth()}`); resolve(slot); }, isCancelled };
      this._pausedQueue.push(entry);
      if (isCancelled && typeof isCancelled.onCancel === 'function') {
        isCancelled.onCancel(() => {
          if (this.removePaused(entry)) {
            reject(Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' }));
          }
        });
      }
    });
  }

  private _sendWaiters: Array<{ wake: () => void; isCancelled?: () => boolean }> = [];

  private _waitForParkPlace(isCancelled?: IsCancelledFn): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let offCancel: (() => void) | null = null;
      const waiter = {
        wake: () => {
          if (settled) return;
          settled = true;
          if (offCancel) offCancel();
          resolve();
        },
        isCancelled,
      };
      this._sendWaiters.push(waiter);
      if (isCancelled && typeof isCancelled.onCancel === 'function') {
        offCancel = isCancelled.onCancel(() => {
          if (settled) return;
          settled = true;
          const idx = this._sendWaiters.indexOf(waiter);
          if (idx >= 0) this._sendWaiters.splice(idx, 1);
          reject(Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' }));
        });
      }
    });
  }

  private _wakeSendWaiters(): void {
    while (this._sendWaiters.length > 0 && this._pausedQueue.length < this.cryptoLimit) {
      const waiter = this._sendWaiters.shift()!;
      if (waiter.isCancelled && waiter.isCancelled()) continue;
      waiter.wake();
      break;
    }
  }

  /** Removes a paused waiter (cancel); false when already granted. */
  removePaused(entry: { grant: (slot: UploadSlot) => void; isCancelled?: () => boolean }): boolean {
    const idx = this._pausedQueue.indexOf(entry);
    if (idx < 0) return false;
    this._pausedQueue.splice(idx, 1);
    // A cancelled waiter frees its window seat for the next encryptor.
    this._drainCrypto();
    this._wakeSendWaiters();
    return true;
  }

  private _drainPaused(): void {
    while (this._slots.length < this.maxUploads && this._pausedQueue.length > 0) {
      const entry = this._pausedQueue.shift()!;
      if (entry.isCancelled && entry.isCancelled()) continue;
      const slot = createUploadSlot();
      this._slots.push(slot);
      entry.grant(slot);
    }
    this._wakeSendWaiters();
    if (this._pausedQueue.length >= 0) this._onActivity();
    // A paused waiter promoted to an active slot freed a window seat.
    this._drainCrypto();
  }

  private _drainCrypto(): void {
    while (this._cryptoQueue.length > 0 && this._hasWindow()) {
      const next = this._cryptoQueue.shift()!;
      next();
    }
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
    this._drainPaused();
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