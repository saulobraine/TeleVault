export const MIN_TRANSFERS = 1;
export const MAX_TRANSFERS = 100;
export const DEFAULT_TRANSFERS = 4;

export const MIN_LOGICAL_PART_CONCURRENCY = 1;
export const MAX_LOGICAL_PART_CONCURRENCY = 16;
export const DEFAULT_LOGICAL_PART_CONCURRENCY = 1;

export const MIN_LOGICAL_PART_MIB = 1;
export const MAX_LOGICAL_PART_MIB = 1999;
export const DEFAULT_LOGICAL_PART_MIB = 20;

export const TELEGRAM_MAX_PARTS = 4000;

export const DEFAULT_TUNING = {
  uploadLanes: 2,
  partSizeKib: 512,
  transfers: DEFAULT_TRANSFERS,
  // Logical messages can run concurrently only across distinct globally reserved bots.
  logicalPartConcurrency: DEFAULT_LOGICAL_PART_CONCURRENCY,
  logicalPartMib: DEFAULT_LOGICAL_PART_MIB,
  msgCacheTtlMs: 1800000,
  readParallelism: 4,
  writeParallelism: 4,
  // Espelham derivePrewarm(DEFAULT_TRANSFERS): 4 transfers => 8 workers, 200/400.
  prewarmMaxFiles: 200,
  prewarmMaxQueue: 400,
  prewarmWorkers: 8,
  prewarmBatch: 100,
  minIntervalMs: 170,
  startIntervalMs: 250,
  maxIntervalMs: 1000,
  floodIntervalMs: 250,
  floodMarginMs: 2500,
  jitterMs: 100,
  cooldownMs: 5000,
  increaseFactor: 1.5,
  // Slow multiplicative recovery: avoid returning immediately to the rate that caused FLOOD_WAIT.
  decayFactor: 0.9,
  decayEvery: 24,
  // Timeout por parte MTProto (SaveFilePart). Default = PART_SEND_TIMEOUT_MS
  // historico de upload-helpers.ts; configuravel p/ links lentos.
  partSendTimeoutMs: 45000,
  // Limite agregado de banda em KiB/s (0 = ilimitado).
  uploadLimitKibPerSec: 0,
  downloadLimitKibPerSec: 0,
  // ponytail: noop proposital — o wiring injeta o logger via options.log do Engine.
  // console.log aqui derruba a GUI empacotada (EPIPE, AGENTS.md §7). Upgrade: injetar logger real ao montar o Tuning.
  log: () => undefined,
};

/**
 * Telegram requires every MTProto part to divide 512 KiB evenly and never exceed
 * 512 KiB. Larger values cause GramJS payload rejection and FILE_PART_TOO_BIG.
 * The list stays ascending because normalizePartSizeKib picks the largest value
 * not exceeding the request. Logical parts are capped separately to leave room
 * for AES-GCM overhead within the 4000-part conservative limit.
 */
export const VALID_PART_SIZES_KIB: readonly number[] = [64, 128, 256, 512];

export function clampTransfers(val: unknown): number {
  if (val === undefined || val === null || val === '') return DEFAULT_TRANSFERS;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return DEFAULT_TRANSFERS;
  return Math.max(MIN_TRANSFERS, Math.min(MAX_TRANSFERS, n));
}

/**
 * Prewarm is a background warmer, not a second uploader: it must scale with the
 * user's simultaneous-transfer setting instead of carrying its own fixed budget.
 *
 * Regression it fixes: on a 13k-file vault the fixed 300 files / 600 queue per
 * folder listing produced 360 preview uploads in the first 2 minutes after
 * launch (808 small + 77 large parts), saturating network and disk while real
 * transfers were also running.
 *
 * Rule (owner's words): twice the configured simultaneous transfers.
 *   workers = 2 * transfers      (transfers=4 -> 8, transfers=10 -> 20)
 *   files   = 25 * workers       (25 files per worker per listing)
 *   queue   = 2   * files        (a listing may leave half the queue pending)
 * A worker is one in-flight `_trecho` read; the two-per-transfer ratio keeps the
 * ~5 s preview read (1-2 chunks + flood cooldown) amortized against the real
 * upload lane without starving it.
 *
 * Returned values are the consumer-facing ones (prewarm.ts reads them straight
 * off `tuning`), so they are NOT floored at 1: 0 means "prewarm disabled".
 */
export function derivePrewarm(transfers: number): { workers: number; maxFiles: number; maxQueue: number } {
  const workers = Math.max(0, Math.min(32, clampTransfers(transfers) * 2));
  const maxFiles = Math.min(2000, Math.max(25, workers * 25));
  const maxQueue = Math.min(4000, maxFiles * 2);
  return { workers, maxFiles, maxQueue };
}

export function clampLogicalPartMib(val: unknown): number {
  if (val === undefined || val === null || val === '') return DEFAULT_LOGICAL_PART_MIB;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n < MIN_LOGICAL_PART_MIB) return DEFAULT_LOGICAL_PART_MIB;
  return Math.max(MIN_LOGICAL_PART_MIB, Math.min(MAX_LOGICAL_PART_MIB, n));
}

export function minPartSizeKibForLogicalPart(logicalPartMib: number, maxParts: number = TELEGRAM_MAX_PARTS): number {
  const mib = clampLogicalPartMib(logicalPartMib);
  const minKib = (mib * 1024) / Math.max(1, maxParts);
  for (const candidate of VALID_PART_SIZES_KIB) {
    if (candidate >= minKib) return candidate;
  }
  return VALID_PART_SIZES_KIB[VALID_PART_SIZES_KIB.length - 1];
}

export function normalizePartSizeKib(kib: number): number {
  const n = Number(kib);
  if (!Number.isFinite(n)) return 512;
  let best = 64;
  for (const v of VALID_PART_SIZES_KIB) if (v <= n) best = v;
  return best;
}

export type Tuning = typeof DEFAULT_TUNING;
export type SerializableTuning = Omit<Tuning, 'log'>;

export function toSerializableTuning(tuning: Tuning): SerializableTuning {
  const { log: _log, ...rest } = tuning;
  return rest;
}

const clamp = (v: unknown, min: number, max: number, def: number): number => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};

/** Merges user config over the defaults, clamping every value to a safe range. */
export function resolveTuning(raw: unknown): Tuning {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_TUNING };
  const r = raw as Record<string, unknown>;
  const logicalPartMib = clampLogicalPartMib(r.logicalPartMib ?? r.partSizeMib);
  const requestedKib = normalizePartSizeKib(r.partSizeKib as number);
  const minRequiredKib = minPartSizeKibForLogicalPart(logicalPartMib);
  const transfers = clampTransfers(r.transfers);
  const derived = derivePrewarm(transfers);
  // Prewarm defaults follow the transfer setting. Explicit values (including
  // prewarmWorkers: 0 to disable) are honoured, but files/queue are capped by
  // the derived ceiling so a legacy 300/600 config can still saturate I/O.
  const prewarmWorkers = r.prewarmWorkers === 0
    ? 0
    : clamp(r.prewarmWorkers, 2, 32, derived.workers);
  const prewarmMaxFiles = Math.min(clamp(r.prewarmMaxFiles, 0, 5000, derived.maxFiles), derived.maxFiles);
  const prewarmMaxQueue = Math.min(clamp(r.prewarmMaxQueue, 0, 10000, derived.maxQueue), derived.maxQueue);
  const t: Tuning = {
    ...DEFAULT_TUNING,
    uploadLanes: clamp(r.uploadLanes, 1, 8, DEFAULT_TUNING.uploadLanes),
    partSizeKib: Math.max(requestedKib, minRequiredKib),
    transfers,
    logicalPartConcurrency: clamp(r.logicalPartConcurrency, MIN_LOGICAL_PART_CONCURRENCY, MAX_LOGICAL_PART_CONCURRENCY, DEFAULT_LOGICAL_PART_CONCURRENCY),
    logicalPartMib,
    msgCacheTtlMs: clamp(r.msgCacheTtlMs, 1000, Infinity, DEFAULT_TUNING.msgCacheTtlMs),
    readParallelism: clamp(r.readParallelism, 1, 16, DEFAULT_TUNING.readParallelism),
    writeParallelism: clamp(r.writeParallelism, 1, 16, DEFAULT_TUNING.writeParallelism),
    prewarmMaxFiles,
    prewarmMaxQueue,
    prewarmWorkers,
    prewarmBatch: clamp(r.prewarmBatch, 1, 200, DEFAULT_TUNING.prewarmBatch),
    minIntervalMs: clamp(r.minIntervalMs, 0, 10000, DEFAULT_TUNING.minIntervalMs),
    startIntervalMs: clamp(r.startIntervalMs, 0, 10000, DEFAULT_TUNING.startIntervalMs),
    maxIntervalMs: clamp(r.maxIntervalMs, 0, 60000, DEFAULT_TUNING.maxIntervalMs),
    floodIntervalMs: clamp(r.floodIntervalMs, 0, 60000, DEFAULT_TUNING.floodIntervalMs),
    floodMarginMs: clamp(r.floodMarginMs, 0, 60000, DEFAULT_TUNING.floodMarginMs),
    jitterMs: clamp(r.jitterMs, 0, 5000, DEFAULT_TUNING.jitterMs),
    cooldownMs: clamp(r.cooldownMs, 0, 120000, DEFAULT_TUNING.cooldownMs),
    increaseFactor: clamp(r.increaseFactor, 1, 10, DEFAULT_TUNING.increaseFactor),
    decayFactor: clamp(r.decayFactor, 0, 1, DEFAULT_TUNING.decayFactor),
    decayEvery: clamp(r.decayEvery, 1, 100, DEFAULT_TUNING.decayEvery),
    partSendTimeoutMs: clamp(r.partSendTimeoutMs, 5000, 300000, DEFAULT_TUNING.partSendTimeoutMs),
    uploadLimitKibPerSec: clamp(r.uploadLimitKibPerSec, 0, Infinity, DEFAULT_TUNING.uploadLimitKibPerSec),
    downloadLimitKibPerSec: clamp(r.downloadLimitKibPerSec, 0, Infinity, DEFAULT_TUNING.downloadLimitKibPerSec),
  };
  // Gate invariants: start >= min, max >= flood >= min.
  t.startIntervalMs = Math.max(t.startIntervalMs, t.minIntervalMs);
  t.floodIntervalMs = Math.max(t.floodIntervalMs, t.minIntervalMs);
  t.maxIntervalMs = Math.max(t.maxIntervalMs, t.floodIntervalMs);
  return t;
}