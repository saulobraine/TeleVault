export const MIN_TRANSFERS = 1;
export const MAX_TRANSFERS = 100;
export const DEFAULT_TRANSFERS = 4;

export const MIN_LOGICAL_PART_MIB = 1;
export const MAX_LOGICAL_PART_MIB = 2048;
export const DEFAULT_LOGICAL_PART_MIB = 20;

export const TELEGRAM_MAX_PARTS = 4000;

export const DEFAULT_TUNING = {
  uploadLanes: 2,
  partSizeKib: 512,
  transfers: DEFAULT_TRANSFERS,
  logicalPartMib: DEFAULT_LOGICAL_PART_MIB,
  msgCacheTtlMs: 1800000,
  readParallelism: 4,
  writeParallelism: 4,
  prewarmMaxFiles: 300,
  prewarmMaxQueue: 600,
  prewarmWorkers: 3,
  prewarmBatch: 100,
  minIntervalMs: 170,
  startIntervalMs: 250,
  maxIntervalMs: 1000,
  floodIntervalMs: 250,
  floodMarginMs: 2500,
  jitterMs: 100,
  cooldownMs: 5000,
  increaseFactor: 1.5,
  decayFactor: 0.5,
  decayEvery: 10,
  log: () => undefined,
};

/**
 * Agranding beyond 512 KiB is legitimate for big files: Telegram caps an upload
 * at 4000 parts, so a 2.1 GB file needs ~1 MiB parts and a 2.5 GB file needs
 * them to stay under the cap. Capping at 512 KiB made those uploads impossible
 * and produced FILE_PARTS_INVALID storms. The list stays ascending because
 * normalizePartSizeKib picks the largest value not exceeding the request.
 */
export const VALID_PART_SIZES_KIB: readonly number[] = [64, 128, 256, 512, 1024, 2048];

export function clampTransfers(val: unknown): number {
  if (val === undefined || val === null || val === '') return DEFAULT_TRANSFERS;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return DEFAULT_TRANSFERS;
  return Math.max(MIN_TRANSFERS, Math.min(MAX_TRANSFERS, n));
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
  const t: Tuning = {
    ...DEFAULT_TUNING,
    uploadLanes: clamp(r.uploadLanes, 1, 8, DEFAULT_TUNING.uploadLanes),
    partSizeKib: Math.max(requestedKib, minRequiredKib),
    transfers: clampTransfers(r.transfers),
    logicalPartMib,
    msgCacheTtlMs: clamp(r.msgCacheTtlMs, 1000, Infinity, DEFAULT_TUNING.msgCacheTtlMs),
    readParallelism: clamp(r.readParallelism, 1, 16, DEFAULT_TUNING.readParallelism),
    writeParallelism: clamp(r.writeParallelism, 1, 16, DEFAULT_TUNING.writeParallelism),
    prewarmMaxFiles: clamp(r.prewarmMaxFiles, 0, 5000, DEFAULT_TUNING.prewarmMaxFiles),
    prewarmMaxQueue: clamp(r.prewarmMaxQueue, 0, 10000, DEFAULT_TUNING.prewarmMaxQueue),
    prewarmWorkers: clamp(r.prewarmWorkers, 0, 8, DEFAULT_TUNING.prewarmWorkers),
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
  };
  // Gate invariants: start >= min, max >= flood >= min.
  t.startIntervalMs = Math.max(t.startIntervalMs, t.minIntervalMs);
  t.floodIntervalMs = Math.max(t.floodIntervalMs, t.minIntervalMs);
  t.maxIntervalMs = Math.max(t.maxIntervalMs, t.floodIntervalMs);
  return t;
}