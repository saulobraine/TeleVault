'use strict';

import { observePersistentStartupSignal, type StartupLog } from './startup-timing';

export type RendererReadyObserver = (sender: unknown) => void;
export type SubscribeRendererReady = (listener: RendererReadyObserver) => () => void;

/** Delivers a one-shot notice on renderer readiness, even if readiness exceeds the diagnostic timeout. */
export function observeRendererReadyNotice(
  subscribe: SubscribeRendererReady,
  expectedSender: unknown,
  onReady: () => void,
  log: StartupLog,
  timeoutMs = 45_000,
): () => void {
  return observePersistentStartupSignal('renderer-app-ready', log, (done) => subscribe((sender) => {
    if (sender !== expectedSender) return;
    try {
      onReady();
    } finally {
      done();
    }
  }), timeoutMs);
}
