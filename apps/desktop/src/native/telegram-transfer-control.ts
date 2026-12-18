import type { NativeTransferControl } from './rust-core';

export interface TelegramTransferControlCallbacks {
  isCancelled: () => boolean;
  waitIfPaused: () => Promise<void>;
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
  };
}
