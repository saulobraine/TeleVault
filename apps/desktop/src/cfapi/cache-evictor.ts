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
  onDehydrateError?: (info: { failures: number; firstError: unknown }) => void;
  /** Attempts cap per evaluation (default 25). */
  maxAttemptsPerEvaluation?: number;
  /** Failed-path breaker window in ms (default 60s); 0 disables. */
  failureBreakerMs?: number;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const HIGH_WATERMARK = 0.90;
const LOW_WATERMARK = 0.80;
const DEFAULT_MAX_ATTEMPTS_PER_EVALUATION = 25;
const DEFAULT_FAILURE_BREAKER_MS = 60_000;

export class CacheQuotaEvictor {
  private readonly _maxBytes: number;
  private readonly _dehydrate: (relPath: string) => Promise<void>;
  private readonly _onDehydrateError: ((info: { failures: number; firstError: unknown }) => void) | undefined;
  private readonly _maxAttempts: number;
  private readonly _failureBreakerMs: number;
  /** path -> last failure stamp; breaker window keyed on dehydrate failure. */
  private readonly _failedAt = new Map<string, number>();

  constructor(opts: CacheQuotaEvictorOptions) {
    this._maxBytes = Math.max(0, opts.cacheSizeGB) * BYTES_PER_GB;
    this._dehydrate = opts.dehydratePlaceholder;
    this._onDehydrateError = opts.onDehydrateError;
    this._maxAttempts = Math.max(1, Math.floor(opts.maxAttemptsPerEvaluation ?? DEFAULT_MAX_ATTEMPTS_PER_EVALUATION));
    this._failureBreakerMs = Math.max(0, Math.floor(opts.failureBreakerMs ?? DEFAULT_FAILURE_BREAKER_MS));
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
    let attempts = 0;
    let failures = 0;
    let firstError: unknown;
    for (const candidate of candidates) {
      if (allocatedBytes <= lowLimit) break;
      if (attempts >= this._maxAttempts) break;
      // Breaker: a path that just failed is not retried until the named
      // window passes or it reappears rehydrated (hydrated+fresh access is
      // the caller's entry, not this map — the window is the condition).
      if (this._failureBreakerMs > 0) {
        const failedAt = this._failedAt.get(candidate.path);
        if (failedAt !== undefined && Date.now() - failedAt < this._failureBreakerMs) continue;
      }
      attempts++;
      try {
        await this._dehydrate(candidate.path);
      } catch (err) {
        // One bad file (no longer a placeholder, locked, already converted)
        // must not abort the batch. Its bytes stay allocated, so the loop
        // moves on and still reaches the low watermark with the next files.
        if (!this._onDehydrateError) throw err;
        if (failures === 0) firstError = err;
        failures++;
        this._failedAt.set(candidate.path, Date.now());
        continue;
      }
      this._failedAt.delete(candidate.path);
      allocatedBytes -= candidate.size;
      evicted.push(candidate.path);
    }
    if (failures > 0 && this._onDehydrateError) {
      this._onDehydrateError({ failures, firstError });
    }
    return evicted;
  }
}
