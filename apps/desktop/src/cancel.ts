'use strict';
// Cancellation primitives shared by the rate limiter, byte bucket and Telegram
// upload pipeline. A cancellation predicate is a plain `() => boolean` that may
// optionally expose `onCancel(listener): dispose` for instant wakeup.

export const CANCEL_POLL_MS = 25;

export interface CancellationCheck {
  (): boolean;
  onCancel?: (listener: () => void) => () => void;
}

export function abortUploadError(): Error {
  return Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
}

export function isCancelledNow(isCancelled?: () => boolean): boolean {
  if (typeof isCancelled !== 'function') return false;
  try {
    return Boolean(isCancelled());
  } catch {
    return false;
  }
}

export function isAbortError(error: unknown): boolean {
  const rec = error as { code?: unknown } | null;
  return rec?.code === 'ECONNABORTED';
}

export function isWaitTimeoutError(error: unknown): boolean {
  const rec = error as { code?: unknown; isTransportTimeout?: unknown } | null;
  return rec?.code === 'ETIMEDOUT' && rec?.isTransportTimeout === true;
}

export function isRecoverableWaitError(error: unknown): boolean {
  return isAbortError(error) || isWaitTimeoutError(error);
}

/** Registers `listener` to fire once when the predicate flips; returns a disposer. */
export function onCancelled(isCancelled: CancellationCheck, listener: () => void): () => void {
  if (typeof isCancelled.onCancel === 'function') {
    const dispose = isCancelled.onCancel(listener);
    return typeof dispose === 'function' ? dispose : () => {};
  }
  const timer = setInterval(() => {
    if (isCancelledNow(isCancelled)) listener();
  }, CANCEL_POLL_MS);
  return () => clearInterval(timer);
}

/** Rejects with ECONNABORTED as soon as `isCancelled` flips; abandons the underlying promise safely. */
export function raceCancel<T>(promise: Promise<T>, isCancelled?: CancellationCheck): Promise<T> {
  if (typeof isCancelled !== 'function') return promise;
  if (isCancelledNow(isCancelled)) {
    promise.catch(() => {});
    return Promise.reject(abortUploadError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let dispose = (): void => {};
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      dispose();
      settle();
    };
    const cancelListener = (): void => {
      promise.catch(() => {});
      finish(() => reject(abortUploadError()));
    };
    dispose = onCancelled(isCancelled, cancelListener);
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (isCancelledNow(isCancelled)) cancelListener();
  });
}

/** Rejects with a named ETIMEDOUT after `timeoutMs` while leaving the underlying promise abandoned. */
export function raceTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      reject(Object.assign(new Error(`ETIMEDOUT: timeout em ${message} (${timeoutMs}ms)`), {
        code: 'ETIMEDOUT',
        isTransportTimeout: true,
        isPartTimeout: false,
      }));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sleepCancelable(ms: number, isCancelled?: CancellationCheck): Promise<void> {
  if (typeof isCancelled !== 'function') return sleep(ms);
  if (isCancelledNow(isCancelled)) throw abortUploadError();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dispose = (): void => {};
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      dispose();
      if (error) reject(error);
      else resolve();
    };
    timer = setTimeout(() => finish(), Math.max(0, ms));
    dispose = onCancelled(isCancelled, () => finish(abortUploadError()));
    if (isCancelledNow(isCancelled)) finish(abortUploadError());
  });
}
