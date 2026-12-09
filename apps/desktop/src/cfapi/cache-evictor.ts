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
   * Called when one file cannot be dehydrated. When supplied, the batch
   * continues with the next candidate; without it the failure propagates,
   * so callers that cannot log still surface the error instead of hiding it.
   */
  onDehydrateError?: (relPath: string, err: unknown) => void;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const HIGH_WATERMARK = 0.90;
const LOW_WATERMARK = 0.80;

export class CacheQuotaEvictor {
  private readonly _maxBytes: number;
  private readonly _dehydrate: (relPath: string) => Promise<void>;
  private readonly _onDehydrateError: ((relPath: string, err: unknown) => void) | undefined;

  constructor(opts: CacheQuotaEvictorOptions) {
    this._maxBytes = Math.max(0, opts.cacheSizeGB) * BYTES_PER_GB;
    this._dehydrate = opts.dehydratePlaceholder;
    this._onDehydrateError = opts.onDehydrateError;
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
    for (const candidate of candidates) {
      if (allocatedBytes <= lowLimit) break;
      try {
        await this._dehydrate(candidate.path);
      } catch (err) {
        // One bad file (no longer a placeholder, locked, already converted)
        // must not abort the batch. Its bytes stay allocated, so the loop
        // moves on and still reaches the low watermark with the next files.
        if (!this._onDehydrateError) throw err;
        this._onDehydrateError(candidate.path, err);
        continue;
      }
      allocatedBytes -= candidate.size;
      evicted.push(candidate.path);
    }
    return evicted;
  }
}
