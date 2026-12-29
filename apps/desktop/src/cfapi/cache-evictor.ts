'use strict';

import type { PinState } from './sync-journal';

export interface EvictableEntry {
  path: string;
  size: number;
  hydrated: boolean;
  inSync: boolean;
  pinState: PinState;
  lastAccessMs: number;
}

export interface DehydrateErrorSummary {
  failures: number;
  firstError: unknown;
  skippedBackoff: number;
  evicted: number;
  sample: string[];
}

export interface CacheQuotaEvictorOptions {
  cacheSizeGB: number;
  dehydratePlaceholder: (relPath: string) => Promise<void>;
  /**
   * Called ONCE per evaluation that had failures, with the aggregate count
   * and the first error seen (freeze fix 2026-12-12: the per-file callback
   * produced 241k log lines/day re-trying the same broken placeholders).
   * When supplied, the batch continues with the next candidate; without
   * it the first failure propagates, so callers that cannot log still
   * surface the error instead of hiding it.
   */
  onDehydrateError?: (info: DehydrateErrorSummary) => void;
  /** Attempts cap per evaluation (default 25). */
  maxAttemptsPerEvaluation?: number;
  /** Legacy fixed failed-path breaker window in ms; 0 disables backoff. */
  failureBreakerMs?: number;
  /** Exponential per-path backoff steps in ms (default: 5m -> 15m -> 1h -> 6h). */
  backoffScheduleMs?: readonly number[];
  /** Hard cap on tracked backoff entries to avoid unbounded memory growth. */
  maxBackoffEntries?: number;
  /** Injectable clock for deterministic tests (default: Date.now). */
  nowMs?: () => number;
}

interface PathBackoffState {
  failures: number;
  retryAt: number;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const HIGH_WATERMARK = 0.90;
const LOW_WATERMARK = 0.80;
const DEFAULT_MAX_ATTEMPTS_PER_EVALUATION = 25;
const DEFAULT_BACKOFF_SCHEDULE_MS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
];
const DEFAULT_MAX_BACKOFF_ENTRIES = 10_000;
const FAILED_SAMPLE_LIMIT = 5;

function resolveBackoffSchedule(opts: CacheQuotaEvictorOptions): readonly number[] {
  if (opts.backoffScheduleMs && opts.backoffScheduleMs.length > 0) {
    return opts.backoffScheduleMs.map((ms) => Math.max(0, Math.floor(ms)));
  }
  if (opts.failureBreakerMs !== undefined) {
    const fixed = Math.max(0, Math.floor(opts.failureBreakerMs));
    return fixed === 0 ? [] : [fixed];
  }
  return DEFAULT_BACKOFF_SCHEDULE_MS;
}

export class CacheQuotaEvictor {
  private readonly _maxBytes: number;
  private readonly _dehydrate: (relPath: string) => Promise<void>;
  private readonly _onDehydrateError: ((info: DehydrateErrorSummary) => void) | undefined;
  private readonly _maxAttempts: number;
  private readonly _backoffScheduleMs: readonly number[];
  private readonly _maxBackoffEntries: number;
  private readonly _nowMs: () => number;
  /** path -> { failures, retryAt }; exponential cooldown keyed per failing path. */
  private readonly _pathBackoff = new Map<string, PathBackoffState>();

  constructor(opts: CacheQuotaEvictorOptions) {
    this._maxBytes = Math.max(0, opts.cacheSizeGB) * BYTES_PER_GB;
    this._dehydrate = opts.dehydratePlaceholder;
    this._onDehydrateError = opts.onDehydrateError;
    this._maxAttempts = Math.max(1, Math.floor(opts.maxAttemptsPerEvaluation ?? DEFAULT_MAX_ATTEMPTS_PER_EVALUATION));
    this._backoffScheduleMs = resolveBackoffSchedule(opts);
    this._maxBackoffEntries = Math.max(1, Math.floor(opts.maxBackoffEntries ?? DEFAULT_MAX_BACKOFF_ENTRIES));
    this._nowMs = opts.nowMs ?? Date.now;
  }

  get trackedBackoffCount(): number {
    return this._pathBackoff.size;
  }

  private _isInBackoff(relPath: string, now: number): boolean {
    if (this._backoffScheduleMs.length === 0) return false;
    const state = this._pathBackoff.get(relPath);
    if (!state) return false;
    return now < state.retryAt;
  }

  private _recordFailure(relPath: string, now: number): void {
    if (this._backoffScheduleMs.length === 0) return;
    const previous = this._pathBackoff.get(relPath);
    const failures = (previous?.failures ?? 0) + 1;
    const stepIndex = Math.min(failures - 1, this._backoffScheduleMs.length - 1);
    const delayMs = this._backoffScheduleMs[stepIndex];
    this._pathBackoff.delete(relPath);
    if (this._pathBackoff.size >= this._maxBackoffEntries) {
      this._pruneBackoff(now);
    }
    this._pathBackoff.set(relPath, { failures, retryAt: now + delayMs });
  }

  private _pruneBackoff(now: number): void {
    for (const [trackedPath, state] of this._pathBackoff) {
      if (now >= state.retryAt) this._pathBackoff.delete(trackedPath);
    }
    if (this._pathBackoff.size < this._maxBackoffEntries) return;
    const oldestKey = this._pathBackoff.keys().next().value;
    if (oldestKey !== undefined) this._pathBackoff.delete(oldestKey);
  }

  async evictIfNeeded(entries: EvictableEntry[]): Promise<string[]> {
    if (this._maxBytes <= 0) return [];
    let allocatedBytes = entries
      .filter((entry) => entry.hydrated)
      .reduce((sum, entry) => sum + entry.size, 0);

    const highLimit = this._maxBytes * HIGH_WATERMARK;
    if (allocatedBytes <= highLimit) return [];

    const lowLimit = this._maxBytes * LOW_WATERMARK;
    const candidates = entries
      .filter((entry) => entry.hydrated && entry.inSync && entry.pinState === 'unspecified')
      .sort((a, b) => a.lastAccessMs - b.lastAccessMs);

    const evicted: string[] = [];
    const failedSample: string[] = [];
    let attempts = 0;
    let skippedBackoff = 0;
    let failures = 0;
    let firstError: unknown;
    for (const candidate of candidates) {
      if (allocatedBytes <= lowLimit) break;
      if (attempts >= this._maxAttempts) break;
      const now = this._nowMs();
      if (this._isInBackoff(candidate.path, now)) {
        skippedBackoff++;
        continue;
      }
      attempts++;
      try {
        await this._dehydrate(candidate.path);
      } catch (err) {
        if (!this._onDehydrateError) throw err;
        if (failures === 0) firstError = err;
        failures++;
        if (failedSample.length < FAILED_SAMPLE_LIMIT) failedSample.push(candidate.path);
        this._recordFailure(candidate.path, this._nowMs());
        continue;
      }
      this._pathBackoff.delete(candidate.path);
      allocatedBytes -= candidate.size;
      evicted.push(candidate.path);
    }
    if (failures > 0 && this._onDehydrateError) {
      this._onDehydrateError({
        failures,
        firstError,
        skippedBackoff,
        evicted: evicted.length,
        sample: failedSample,
      });
    }
    return evicted;
  }
}
