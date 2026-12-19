import type { NativeTransferControl } from './rust-core';

export interface TelegramTransferControlCallbacks {
  isCancelled: () => boolean;
  waitIfPaused: () => Promise<void>;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}

export type NativeTelegramTransferControlFactory = () => NativeTransferControl;

/**
 * Creates an optional native control only when explicitly enabled. Loader or
 * ABI failures are reported to the caller so the TypeScript control remains
 * authoritative and can continue the upload safely.
 */
export function createNativeTelegramTransferControl(
  enabled: boolean,
  factory: NativeTelegramTransferControlFactory,
  onUnavailable?: (error: unknown) => void,
): TelegramTransferControlCallbacks | null {
  if (!enabled) return null;
  try {
    return bindNativeTransferControl(factory());
  } catch (error) {
    onUnavailable?.(error);
    return null;
  }
}

/**
 * Adapts the Rust-owned cooperative control handle to the callbacks already
 * consumed by GramJS upload workers. No upload is started by this adapter.
 */
export function bindNativeTransferControl(
  control: NativeTransferControl,
): TelegramTransferControlCallbacks {
  return {
    isCancelled: () => control.isCancelled(),
    waitIfPaused: () => control.waitUntilRunning(),
    pause: () => control.pause(),
    resume: () => control.resume(),
    cancel: () => control.cancel(),
  };
}
