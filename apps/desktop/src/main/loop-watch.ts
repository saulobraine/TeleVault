'use strict';

/**
 * Event-loop watchdog for the main process.
 *
 * The production hang (main-2026-12-08.log:1365) showed a 30 s startup timer
 * firing 4.2 s late — a timer can only slip that far when the loop is busy with
 * synchronous CPU work. This module turns that observation into evidence: it
 * measures the real gap between ticks and, when it exceeds `thresholdMs`, logs
 * the delay together with a stack sample taken at that moment, so the culprit
 * function is named instead of guessed.
 *
 * Enabled with TELEVAULT_LOOP_WATCH=1 (any truthy value). Zero cost otherwise.
 */

export interface LoopWatchSample {
  /** Observed gap between the expected tick time and the real one. */
  delayMs: number;
  /** First line of the stack captured during the delay, for attribution. */
  stack: string;
}

export interface LoopWatchOptions {
  intervalMs?: number;
  thresholdMs?: number;
  log: (line: string) => void;
  /** Injected for tests; defaults to process.hrtime.bigint. */
  now?: () => bigint;
  /** Injected for tests; defaults to Error().stack. */
  captureStack?: () => string;
  /** How many alerts to emit before staying quiet. Default 20. */
  maxAlerts?: number;
}

const NS_PER_MS = 1_000_000n;

/** One-line attribution: first `    at ` frame of a V8 stack. */
export function firstStackFrame(stack: string): string {
  const lines = stack.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('at ') && !trimmed.includes('loop-watch')) return trimmed;
  }
  return lines[1]?.trim() ?? '';
}

/**
 * Starts the watchdog. Returns a stop function. The timer is unref'd so it can
 * never keep the process alive on its own.
 */
export function startLoopWatch(options: LoopWatchOptions): () => void {
  const intervalMs = Math.max(1, options.intervalMs ?? 10);
  const thresholdMs = Math.max(1, options.thresholdMs ?? 50);
  const now = options.now ?? (() => process.hrtime.bigint());
  const captureStack = options.captureStack ?? (() => new Error('loop-watch').stack ?? '');
  const maxAlerts = options.maxAlerts ?? 20;
  let alerts = 0;
  let expected = now();

  const timer = setInterval(() => {
    const actual = now();
    const expectedDelta = BigInt(intervalMs) * NS_PER_MS;
    const delayMs = Number(actual - expected - expectedDelta) / Number(NS_PER_MS);
    expected = actual;
    if (delayMs < thresholdMs) return;
    if (alerts >= maxAlerts) return;
    alerts++;
    options.log(
      `[loop-watch] bloqueio de ${Math.round(delayMs)}ms (limite ${thresholdMs}ms) em ${firstStackFrame(captureStack())}`,
    );
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return () => clearInterval(timer);
}

/** True when TELEVAULT_LOOP_WATCH is set to a truthy value. */
export function loopWatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.TELEVAULT_LOOP_WATCH ?? '').trim().toLowerCase();
  return raw !== '' && raw !== '0' && raw !== 'false' && raw !== 'off';
}
