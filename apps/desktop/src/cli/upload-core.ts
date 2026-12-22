'use strict';
// Headless CLI upload core: logical-part planning, bounded parallel sends,
// per-part retry with backoff, sparse checkpoint resume and cancel rollback.
// Transport and persistence are injected ports; production wiring adapts
// TelegramStorage.uploadFile plus UploadCheckpointStore. This module imports
// no Electron/GUI code; sizing reuses helpers from ../tuning and the canonical Telegram limits from ../telegram/protocol (pure graph: node stdlib, big-integer, brand, crypto). Optional streaming ports deliver lazy per-part chunk streams, bounding per-worker memory by chunk size instead of part size.
// ponytail: single-file CLI upload facade by wave scope; split planning into
// upload-plans.ts when a second consumer appears (ceiling: ~800 lines).

import {
  clampLogicalPartMib,
  clampTransfers,
  normalizePartSizeKib,
  TELEGRAM_MAX_PARTS,
  VALID_PART_SIZES_KIB,
} from '../tuning';
import { LARGE_FILE_THRESHOLD, UPLOAD_PART_SIZE } from '../telegram/protocol';

const KIB_BYTES = 1024;
const MIB_BYTES = 1024 * 1024;
const DEFAULT_MAX_ATTEMPTS = 4;
const MAX_ATTEMPTS_LIMIT = 8;
const DEFAULT_BASE_DELAY_MS = 250;
const MAX_BASE_DELAY_MS = 60000;
const MAX_RETRY_DELAY_MS = 8000;
const RETRY_JITTER_MS = 250;
const MAX_WORKERS = 16;

/** One logical (CLI-level) part of the source file. */
export interface UploadPartPlan { partIndex: number; plainStart: number; plainEnd: number; plainSize: number; encSize: number; }
/** A part already accepted by the remote side. */
export interface CompletedPart { partIndex: number; msgId: number; plainSize: number; encSize: number; }
/** Serializable resume record persisted through CheckpointStorePort. */
export interface UploadCheckpointRecord { version: 1; checkpointKey: string; totalPlainSize: number; partSizeBytes: number; contentDigest: string; completedParts: CompletedPart[]; }
/** Reads the payload bytes for one planned part (post-encryption length). */
export interface PartReader { readPart(plan: UploadPartPlan): Promise<Uint8Array>; }
/** Sends one part payload and returns the remote message id. */
export interface PartSender {
  sendPart(plan: UploadPartPlan, payload: Uint8Array): Promise<{ msgId: number }>;
  /** Optional post-send integrity check (e.g. read-back digest); throwing rejects the part before checkpoint/commit. */
  verifyPart?(plan: UploadPartPlan, payload: Uint8Array, msgId: number): Promise<void>;
}
/** Lazy payload handle for one part; the sender consumes it incrementally and must never buffer the whole part. */
export interface StreamingPartPayload {
  readonly byteLength: number;
  readonly bytesRead: number;
  openStream(): AsyncIterable<Uint8Array>;
  close?: () => Promise<void> | void;
}
/** Opens a fresh lazy stream per attempt (retry re-opens). */
export interface StreamingPartReader { openPart(plan: UploadPartPlan): Promise<StreamingPartPayload>; }
export interface StreamingPartSender {
  sendPartStream(plan: UploadPartPlan, payload: StreamingPartPayload): Promise<{ msgId: number }>;
  /** Optional post-send integrity check (same contract as PartSender.verifyPart); throwing rejects the part before checkpoint/commit. */
  verifyPartStream?(plan: UploadPartPlan, payload: StreamingPartPayload, msgId: number): Promise<void>;
}
/** Deletes already-sent parts (rollback on explicit cancel / stale resume). */
export interface PartDeleter { deleteParts(parts: readonly CompletedPart[]): Promise<void>; }
/** Atomic per-key checkpoint persistence used for resume across runs. */
export interface CheckpointStorePort {
  loadCheckpoint(key: string): Promise<UploadCheckpointRecord | null>;
  saveCheckpoint(key: string, record: UploadCheckpointRecord): Promise<void>;
  clearCheckpoint(key: string): Promise<void>;
}

/** Incremental checkpoint delta: only parts completed since the previous flush. */
export interface UploadCheckpointDelta {
  version: 1;
  checkpointKey: string;
  totalPlainSize: number;
  partSizeBytes: number;
  contentDigest: string;
  newParts: CompletedPart[];
}

/**
 * Additive delta persistence with the same resume contract as
 * CheckpointStorePort: loadCheckpoint returns the reconstructed full record;
 * appends are idempotent per partIndex and may be compacted by the adapter.
 * When both stores are injected, the delta store takes precedence.
 */
export interface CheckpointDeltaStorePort {
  loadCheckpoint(key: string): Promise<UploadCheckpointRecord | null>;
  appendCheckpointDelta(key: string, delta: UploadCheckpointDelta): Promise<void>;
  clearCheckpoint(key: string): Promise<void>;
}
export interface UploadCoreDeps {
  reader?: PartReader;
  sender?: PartSender;
  streamReader?: StreamingPartReader;
  streamSender?: StreamingPartSender;
  deleter?: PartDeleter;
  checkpointStore?: CheckpointStorePort;
  checkpointDeltaStore?: CheckpointDeltaStorePort;
  encryptedSizeForPlain?: (plainSize: number) => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  /**
   * Retry classification override. Absent = defaultIsRetryable (permissive:
   * everything retries except cancel/abort/explicit retryable:false). The CLI
   * entrypoint overrides with a strict retryable===true predicate (H4): the
   * divergence is deliberate and pinned by cli-hunt-vega-retry-contract tests.
   */
  isRetryable?: (error: unknown) => boolean;
  /**
   * Daily-log sink (same line sink the engine/CLI already use). When set,
   * the core emits named lines for file/part lifecycle so a failure leaves
   * evidence in `main-YYYY-MM-DD.log` instead of only in-memory progress.
   * Lines carry sizes/indexes/error codes only — never secrets or content.
   */
  log?: (line: string) => void;
}

export interface PlanLogicalPartsOptions { totalPlainSize: number; partSizeMib?: number; encrypted?: boolean; encryptedSizeForPlain?: (plainSize: number) => number; }
export interface PlanTelegramSubPartsOptions { sizeBytes: number; requestedPartSizeKib?: number; maxParts?: number; }
/** Sub-part sizing for one Telegram message, mirroring TelegramStorage._uploadParts. */
export interface TelegramSubPartPlan { partSizeBytes: number; partCount: number; upgraded: boolean; }
export interface UploadProgress { completedParts: number; totalParts: number; completedPlainBytes: number; totalPlainSize: number; partIndex?: number; }

export interface UploadFileRequest {
  checkpointKey: string;
  totalPlainSize: number;
  contentDigest: string;
  partSizeMib?: number;
  encrypted?: boolean;
  concurrency?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

export interface UploadCoreResult {
  checkpointKey: string;
  totalPlainSize: number;
  partSizeBytes: number;
  parts: CompletedPart[];
  resumedParts: number;
  sentParts: number;
  retries: number;
  elapsedMs: number;
  throughputBytesPerSecond: number;
}
/** The user cancelled the upload; sent parts were rolled back when a deleter exists. */
export class UploadCancelledError extends Error {
  readonly code: string = 'ECONNABORTED';
  readonly completedParts: CompletedPart[];
  readonly rollbackError?: unknown;

  constructor(completedParts: CompletedPart[], rollbackError?: unknown) {
    super('Envio cancelado pelo cliente');
    this.name = 'UploadCancelledError';
    this.completedParts = completedParts;
    if (rollbackError !== undefined) this.rollbackError = rollbackError;
  }
}

/** A part (or the checkpoint) failed definitively; sent parts stay resumable. */
export class UploadFailedError extends Error {
  readonly code: string = 'EUPLOADFAILED';
  override readonly cause: unknown;
  readonly failedPartIndex: number;
  readonly completedParts: CompletedPart[];

  constructor(message: string, details: { cause: unknown; failedPartIndex: number; completedParts: CompletedPart[] }) {
    super(message);
    this.name = 'UploadFailedError';
    this.cause = details.cause;
    this.failedPartIndex = details.failedPartIndex;
    this.completedParts = details.completedParts;
  }
}

class CheckpointSaveError extends Error {
  readonly originalError: unknown;

  constructor(originalError: unknown) {
    super('checkpoint save failed');
    this.name = 'CheckpointSaveError';
    this.originalError = originalError;
  }
}

interface UploadFailure {
  error: unknown;
  failedPartIndex: number;
}

interface UploadRunState {
  request: UploadFileRequest;
  plans: UploadPartPlan[];
  partSizeBytes: number;
  pending: UploadPartPlan[];
  completedByIndex: Map<number, CompletedPart>;
  resumedCount: number;
  cursor: number;
  retries: number;
  streaming: boolean;
  failure: UploadFailure | null;
  checkpointQueue: Promise<void>;
  persistedIndexes: Set<number>;
}

function assertSafeSize(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(fieldName + ' deve ser inteiro seguro nao negativo: ' + value);
  }
}

function clampInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  const numericValue = Math.trunc(Number(value));
  if (!Number.isFinite(numericValue)) return fallback;
  return Math.min(maximum, Math.max(minimum, numericValue));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultIsRetryable(error: unknown): boolean {
  if (error instanceof UploadCancelledError) return false;
  const candidate = error as { code?: unknown; retryable?: unknown; name?: unknown } | null;
  if (!candidate || typeof candidate !== 'object') return true;
  if (candidate.retryable === false) return false;
  if (candidate.code === 'ECONNABORTED') return false;
  if (candidate.name === 'AbortError') return false;
  return true;
}

function nonRetryableError(message: string): Error {
  return Object.assign(new Error(message), { retryable: false });
}

function sortedCompleted(completedByIndex: Map<number, CompletedPart>): CompletedPart[] {
  const parts = [...completedByIndex.values()];
  parts.sort((leftPart, rightPart) => leftPart.partIndex - rightPart.partIndex);
  return parts;
}

function sumPlainBytes(parts: readonly CompletedPart[]): number {
  let total = 0;
  for (const part of parts) total += part.plainSize;
  return total;
}

/**
 * Splits the plain file into logical parts. Sizes follow clampLogicalPartMib;
 * encrypted plans require the injected size estimator (fail closed, never
 * trust the plain size as the encrypted size).
 */
export function planLogicalParts(options: PlanLogicalPartsOptions): UploadPartPlan[] {
  assertSafeSize(options.totalPlainSize, 'totalPlainSize');
  if (options.encrypted && !options.encryptedSizeForPlain) {
    throw new TypeError('encryptedSizeForPlain port is required when encrypted is true');
  }
  if (options.totalPlainSize === 0) return [];
  const partBytes = clampLogicalPartMib(options.partSizeMib) * MIB_BYTES;
  const plans: UploadPartPlan[] = [];
  let offset = 0;
  let partIndex = 0;
  while (offset < options.totalPlainSize) {
    const plainEnd = Math.min(options.totalPlainSize, offset + partBytes);
    const plainSize = plainEnd - offset;
    const encSize = options.encrypted ? options.encryptedSizeForPlain!(plainSize) : plainSize;
    if (!Number.isSafeInteger(encSize) || encSize < plainSize) {
      throw new TypeError('encryptedSizeForPlain returned an invalid size for part ' + partIndex + ': ' + encSize);
    }
    plans.push({ partIndex, plainStart: offset, plainEnd, plainSize, encSize });
    offset = plainEnd;
    partIndex += 1;
  }
  return plans;
}

/**
 * Picks the MTProto sub-part size for one logical message. Telegram requires
 * each sub-part to divide 512 KiB evenly and never exceed 512 KiB. If the
 * resulting count exceeds the conservative 4000-part cap, fail closed.
 */
export function planTelegramSubParts(options: PlanTelegramSubPartsOptions): TelegramSubPartPlan {
  assertSafeSize(options.sizeBytes, 'sizeBytes');
  const maxParts = options.maxParts ?? TELEGRAM_MAX_PARTS;
  if (!Number.isSafeInteger(maxParts) || maxParts < 1) {
    throw new RangeError('maxParts deve ser inteiro positivo: ' + maxParts);
  }
  const configuredBytes = normalizePartSizeKib(options.requestedPartSizeKib ?? 512) * KIB_BYTES;
  const requestedBytes = options.sizeBytes > LARGE_FILE_THRESHOLD
    ? configuredBytes
    : Math.min(UPLOAD_PART_SIZE, configuredBytes);
  if (options.sizeBytes === 0) {
    return { partSizeBytes: requestedBytes, partCount: 0, upgraded: false };
  }
  const requestedCount = Math.ceil(options.sizeBytes / requestedBytes);
  if (requestedCount <= maxParts) {
    return { partSizeBytes: requestedBytes, partCount: requestedCount, upgraded: false };
  }
  const requiredBytes = Math.ceil(options.sizeBytes / maxParts);
  const minimumBytes = Math.max(requiredBytes, requestedBytes);
  const upgradedKib = VALID_PART_SIZES_KIB.find((candidateKib) => candidateKib * KIB_BYTES >= minimumBytes);
  if (upgradedKib === undefined) {
    throw new Error('Arquivo excede o limite do Telegram de ' + maxParts + ' partes por mensagem.');
  }
  const upgradedBytes = upgradedKib * KIB_BYTES;
  return {
    partSizeBytes: upgradedBytes,
    partCount: Math.ceil(options.sizeBytes / upgradedBytes),
    upgraded: upgradedBytes !== requestedBytes,
  };
}
// H5 contract: a subset is a valid resume state — every PRESENT part is
// strictly validated (range, uniqueness, msgId, plain/enc size vs plan);
// absent indexes simply mean "not done yet" and the run sends them. A torn
// delta never becomes a phantom subset: parseDeltaLines drops unparsable
// lines and an unreadable base falls back with a full resend (cli-delta).
function completedPartsMatchPlans(parts: readonly CompletedPart[], plans: readonly UploadPartPlan[]): boolean {
  if (!Array.isArray(parts)) return false;
  const seenIndexes = new Set<number>();
  for (const part of parts) {
    if (!part || typeof part !== 'object') return false;
    if (!Number.isSafeInteger(part.partIndex) || part.partIndex < 0 || part.partIndex >= plans.length) return false;
    if (seenIndexes.has(part.partIndex)) return false;
    seenIndexes.add(part.partIndex);
    if (!Number.isSafeInteger(part.msgId) || part.msgId <= 0) return false;
    const plan = plans[part.partIndex];
    if (part.plainSize !== plan.plainSize || part.encSize !== plan.encSize) return false;
  }
  return true;
}

function toDeletableParts(parts: readonly CompletedPart[]): CompletedPart[] {
  const deletable: CompletedPart[] = [];
  if (!Array.isArray(parts)) return deletable;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (!Number.isSafeInteger(part.partIndex) || part.partIndex < 0) continue;
    if (!Number.isSafeInteger(part.msgId) || part.msgId <= 0) continue;
    if (!Number.isSafeInteger(part.plainSize) || !Number.isSafeInteger(part.encSize)) continue;
    deletable.push({ partIndex: part.partIndex, msgId: part.msgId, plainSize: part.plainSize, encSize: part.encSize });
  }
  return deletable;
}

/**
 * GUI-free upload orchestrator. One instance may serve many files; all run
 * state lives in a per-call object, so concurrent uploadFile calls are safe.
 */
export class UploadCore {
  private readonly reader: PartReader | undefined;
  private readonly sender: PartSender | undefined;
  private readonly streamReader: StreamingPartReader | undefined;
  private readonly streamSender: StreamingPartSender | undefined;
  private readonly streaming: boolean;
  private readonly deleter: PartDeleter | undefined;
  private readonly checkpointStore: CheckpointStorePort | undefined;
  private readonly checkpointDeltaStore: CheckpointDeltaStorePort | undefined;
  private readonly encryptedSizeForPlain: ((plainSize: number) => number) | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly isRetryable: (error: unknown) => boolean;
  private readonly sleepIsInjected: boolean;
  private readonly log: ((line: string) => void) | undefined;

  private _log(line: string): void {
    try {
      this.log?.(line);
    } catch {
      // Logging must never fail the upload it describes.
    }
  }

  private _errCode(error: unknown): string {
    const candidate = error as { code?: unknown; name?: unknown } | null;
    if (candidate && typeof candidate === 'object') {
      if (typeof candidate.code === 'string' && candidate.code) return candidate.code;
      if (typeof candidate.name === 'string' && candidate.name) return candidate.name;
    }
    return 'Error';
  }

  constructor(deps: UploadCoreDeps) {
    if (!deps || typeof deps !== 'object') {
      throw new TypeError('UploadCore requer portas injetadas.');
    }
    const hasStreamReader = Boolean(deps.streamReader);
    const hasStreamSender = Boolean(deps.streamSender);
    if (hasStreamReader !== hasStreamSender) {
      throw new TypeError('streamReader e streamSender devem ser informados juntos.');
    }
    const hasBytePort = Boolean(deps.reader || deps.sender);
    const hasStreamPort = hasStreamReader || hasStreamSender;
    if (hasBytePort && hasStreamPort) {
      throw new TypeError('reader/sender e streamReader/streamSender nao podem coexistir; informe um unico par de portas.');
    }
    const hasBytePair = Boolean(deps.reader && deps.sender);
    if (!hasBytePair && !hasStreamReader) {
      throw new TypeError('UploadCore requer reader+sender ou streamReader+streamSender.');
    }
    this.reader = deps.reader;
    this.sender = deps.sender;
    this.streamReader = deps.streamReader;
    this.streamSender = deps.streamSender;
    this.streaming = hasStreamReader;
    this.deleter = deps.deleter;
    this.checkpointStore = deps.checkpointStore;
    this.checkpointDeltaStore = deps.checkpointDeltaStore;
    this.encryptedSizeForPlain = deps.encryptedSizeForPlain;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.isRetryable = deps.isRetryable ?? defaultIsRetryable;
    this.sleepIsInjected = deps.sleep !== undefined;
    this.log = deps.log;
  }

  /**
   * Uploads one file through the injected ports.
   * Transient part failure: UploadFailedError, checkpoint preserved for resume.
   * Explicit cancel (AbortSignal): UploadCancelledError; sent parts are rolled
   * back through the deleter port when one is injected.
   */
  async uploadFile(request: UploadFileRequest): Promise<UploadCoreResult> {
    this.validateRequest(request);
    const startedAt = this.now();
    const plans = planLogicalParts({
      totalPlainSize: request.totalPlainSize,
      partSizeMib: request.partSizeMib,
      encrypted: request.encrypted,
      encryptedSizeForPlain: this.encryptedSizeForPlain,
    });
    const state: UploadRunState = {
      request,
      plans,
      partSizeBytes: clampLogicalPartMib(request.partSizeMib) * MIB_BYTES,
      pending: [],
      completedByIndex: new Map<number, CompletedPart>(),
      resumedCount: 0,
      cursor: 0,
      retries: 0,
      streaming: this.streaming,
      failure: null,
      checkpointQueue: Promise.resolve(),
      persistedIndexes: new Set<number>(),
    };
    await this.restoreCheckpoint(state);
    state.pending = plans.filter((plan) => !state.completedByIndex.has(plan.partIndex));
    this._log(`[upload] start key=${request.checkpointKey} total=${request.totalPlainSize} parts=${plans.length} resumed=${state.resumedCount} encrypted=${request.encrypted === true}`);
    if (state.resumedCount > 0) this.emitProgress(state);
    await this.runWorkers(state);
    if (this.isAborted(state)) await this.throwCancelled(state);
    if (state.failure) throw this.buildFailureError(state);
    await this.clearCheckpointOnSuccess(state);
    const result = this.buildResult(state, this.now() - startedAt);
    this._log(`[upload] done key=${request.checkpointKey} parts=${result.parts.length} retries=${result.retries} elapsedMs=${result.elapsedMs}`);
    return result;
  }

  private validateRequest(request: UploadFileRequest): void {
    if (!request || typeof request !== 'object') {
      throw new TypeError('UploadFileRequest obrigatorio.');
    }
    if (typeof request.checkpointKey !== 'string' || !request.checkpointKey.trim()) {
      throw new TypeError('checkpointKey nao vazio e obrigatorio.');
    }
    assertSafeSize(request.totalPlainSize, 'totalPlainSize');
    if (typeof request.contentDigest !== 'string' || !request.contentDigest.trim()) {
      throw new TypeError('contentDigest nao vazio e obrigatorio para validar retomadas.');
    }
    if (request.signal !== undefined && (typeof request.signal !== 'object' || request.signal === null || typeof request.signal.aborted !== 'boolean')) {
      throw new TypeError('signal deve ser um AbortSignal.');
    }
  }

  private isAborted(state: UploadRunState): boolean {
    return state.request.signal?.aborted ?? false;
  }

  private async restoreCheckpoint(state: UploadRunState): Promise<void> {
    if (!this.hasActiveCheckpointStore()) return;
    const key = state.request.checkpointKey;
    let record: UploadCheckpointRecord | null;
    try {
      record = await this.loadActiveCheckpoint(key);
    } catch (error) {
      throw new UploadFailedError('Falha ao ler o checkpoint de upload.', {
        cause: error,
        failedPartIndex: -1,
        completedParts: [],
      });
    }
    if (!record) return;
    if (this.isValidRecord(record, state)) {
      for (const part of record.completedParts) {
        state.completedByIndex.set(part.partIndex, { ...part });
        state.persistedIndexes.add(part.partIndex);
      }
      state.resumedCount = state.completedByIndex.size;
      return;
    }
    await this.discardStaleRecord(state, record);
  }

  private isValidRecord(record: UploadCheckpointRecord, state: UploadRunState): boolean {
    if (!record || typeof record !== 'object') return false;
    if (record.version !== 1) return false;
    if (record.checkpointKey !== state.request.checkpointKey) return false;
    if (record.totalPlainSize !== state.request.totalPlainSize) return false;
    if (record.partSizeBytes !== state.partSizeBytes) return false;
    if (record.contentDigest !== state.request.contentDigest) return false;
    return completedPartsMatchPlans(record.completedParts, state.plans);
  }

  private async discardStaleRecord(state: UploadRunState, record: UploadCheckpointRecord): Promise<void> {
    const staleParts = toDeletableParts(record.completedParts);
    if (this.deleter && staleParts.length > 0) {
      try {
        await this.deleter.deleteParts(staleParts);
      } catch {
        // Best effort: stale cleanup must not block a fresh upload.
      }
    }
    if (!this.hasActiveCheckpointStore()) return;
    try {
      await this.clearActiveCheckpoint(state.request.checkpointKey);
    } catch (error) {
      throw new UploadFailedError('Falha ao descartar o checkpoint obsoleto.', {
        cause: error,
        failedPartIndex: -1,
        completedParts: [],
      });
    }
  }
  private workerLimit(state: UploadRunState): number {
    const requestedWorkers = clampTransfers(state.request.concurrency);
    return Math.max(1, Math.min(MAX_WORKERS, requestedWorkers));
  }

  private async runWorkers(state: UploadRunState): Promise<void> {
    const workerCount = Math.min(this.workerLimit(state), state.pending.length);
    if (workerCount === 0) return;
    const workers: Array<Promise<void>> = [];
    for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
      workers.push(this.runWorker(state));
    }
    await Promise.all(workers);
  }

  private async runWorker(state: UploadRunState): Promise<void> {
    for (;;) {
      if (this.isAborted(state)) return;
      if (state.failure) return;
      const plan = this.takeNextPending(state);
      if (!plan) return;
      try {
        await this.sendPlanWithRetries(state, plan);
      } catch (error) {
        if (this.isAborted(state)) return;
        this.recordFailure(state, plan.partIndex, error);
        return;
      }
    }
  }

  private takeNextPending(state: UploadRunState): UploadPartPlan | undefined {
    if (state.cursor >= state.pending.length) return undefined;
    const plan = state.pending[state.cursor];
    state.cursor += 1;
    return plan;
  }

  private recordFailure(state: UploadRunState, failedPartIndex: number, error: unknown): void {
    if (state.failure) return;
    state.failure = { error, failedPartIndex };
  }

  private async sendPlanWithRetries(state: UploadRunState, plan: UploadPartPlan): Promise<void> {
    const maxAttempts = clampInteger(state.request.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.isAborted(state)) {
        throw new UploadCancelledError(sortedCompleted(state.completedByIndex));
      }
      this._log(`[upload] part-start key=${state.request.checkpointKey} part=${plan.partIndex} attempt=${attempt} plain=${plan.plainSize} enc=${plan.encSize}`);
      try {
        const completedPart = await this.sendPlanOnce(state, plan);
        await this.recordCompleted(state, plan, completedPart);
        this._log(`[upload] part-done key=${state.request.checkpointKey} part=${plan.partIndex} msgId=${completedPart.msgId} attempt=${attempt}`);
        return;
      } catch (error) {
        if (this.isAborted(state)) {
          throw new UploadCancelledError(sortedCompleted(state.completedByIndex));
        }
        if (error instanceof CheckpointSaveError) throw error.originalError;
        if (error instanceof UploadCancelledError) throw error;
        if (!this.isRetryable(error)) {
          this._log(`[upload] part-failed key=${state.request.checkpointKey} part=${plan.partIndex} attempt=${attempt} error=${this._errCode(error)}`);
          throw error;
        }
        if (attempt >= maxAttempts) {
          this._log(`[upload] part-failed key=${state.request.checkpointKey} part=${plan.partIndex} attempts=${attempt} error=${this._errCode(error)}`);
          throw error;
        }
        state.retries += 1;
        const delayMs = this.retryDelayMs(state, attempt);
        this._log(`[upload] part-retry key=${state.request.checkpointKey} part=${plan.partIndex} attempt=${attempt} delayMs=${delayMs} error=${this._errCode(error)}`);
        await this.sleepWithAbort(state, delayMs);
      }
    }
  }

  private async sendPlanOnce(state: UploadRunState, plan: UploadPartPlan): Promise<CompletedPart> {
    if (state.streaming) return this.sendPlanOnceStreaming(state, plan);
    return this.sendPlanOnceBytes(state, plan);
  }

  private async sendPlanOnceBytes(state: UploadRunState, plan: UploadPartPlan): Promise<CompletedPart> {
    const payload = await this.reader!.readPart(plan);
    if (this.isAborted(state)) throw new UploadCancelledError([]);
    if (!payload || typeof payload.byteLength !== 'number' || payload.byteLength !== plan.encSize) {
      const actualSize = payload && typeof payload.byteLength === 'number' ? payload.byteLength : 'nada';
      throw nonRetryableError(
        'Reader devolveu ' + actualSize + ' bytes na parte ' + plan.partIndex + '; esperado ' + plan.encSize + '.',
      );
    }
    const sendResult = await this.sender!.sendPart(plan, payload);
    const msgId = sendResult ? sendResult.msgId : undefined;
    if (typeof msgId !== 'number' || !Number.isSafeInteger(msgId) || msgId <= 0) {
      throw nonRetryableError('Sender devolveu msgId invalido na parte ' + plan.partIndex + ': ' + msgId);
    }
    const completedPart = { partIndex: plan.partIndex, msgId, plainSize: plan.plainSize, encSize: plan.encSize };
    if (this.sender!.verifyPart) {
      try {
        await this.sender!.verifyPart(plan, payload, msgId);
      } catch (error) {
        // The remote part already exists. Preserve its id so cancellation can roll it back.
        if (!this.isAborted(state)) throw error;
      }
    }
    return completedPart;
  }

  private async sendPlanOnceStreaming(state: UploadRunState, plan: UploadPartPlan): Promise<CompletedPart> {
    const payload = await this.streamReader!.openPart(plan);
    try {
      if (this.isAborted(state)) throw new UploadCancelledError([]);
      if (!payload || typeof payload.byteLength !== 'number' || payload.byteLength !== plan.encSize) {
        const declaredSize = payload && typeof payload.byteLength === 'number' ? payload.byteLength : 'nada';
        throw nonRetryableError(
          'StreamingPartReader declarou ' + declaredSize + ' bytes na parte ' + plan.partIndex + '; esperado ' + plan.encSize + '.',
        );
      }
      const sendResult = await this.streamSender!.sendPartStream(plan, payload);
      const msgId = sendResult ? sendResult.msgId : undefined;
      if (typeof msgId !== 'number' || !Number.isSafeInteger(msgId) || msgId <= 0) {
        throw nonRetryableError('StreamingPartSender devolveu msgId invalido na parte ' + plan.partIndex + ': ' + msgId);
      }
      if (payload.bytesRead !== plan.encSize) {
        throw nonRetryableError(
          'Stream da parte ' + plan.partIndex + ' entregou ' + payload.bytesRead + ' de ' + plan.encSize + ' bytes.',
        );
      }
      const completedPart = { partIndex: plan.partIndex, msgId, plainSize: plan.plainSize, encSize: plan.encSize };
      if (this.streamSender!.verifyPartStream) {
        try {
          await this.streamSender!.verifyPartStream(plan, payload, msgId);
        } catch (error) {
          // The remote part already exists. Preserve its id so cancellation can roll it back.
          if (!this.isAborted(state)) throw error;
        }
      }
      return completedPart;
    } finally {
      await this.closePayloadQuietly(payload);
    }
  }

  private async closePayloadQuietly(payload: StreamingPartPayload | undefined): Promise<void> {
    if (!payload || typeof payload.close !== 'function') return;
    try {
      await payload.close();
    } catch {
      // Cleanup failure (e.g. temp file unlink) never masks the send outcome.
    }
  }

  private async recordCompleted(state: UploadRunState, plan: UploadPartPlan, completedPart: CompletedPart): Promise<void> {
    state.completedByIndex.set(plan.partIndex, completedPart);
    await this.persistCheckpoint(state);
    this.emitProgress(state, plan.partIndex);
  }

  private buildRecord(state: UploadRunState): UploadCheckpointRecord {
    return {
      version: 1,
      checkpointKey: state.request.checkpointKey,
      totalPlainSize: state.request.totalPlainSize,
      partSizeBytes: state.partSizeBytes,
      contentDigest: state.request.contentDigest,
      completedParts: sortedCompleted(state.completedByIndex),
    };
  }

  private hasActiveCheckpointStore(): boolean {
    return Boolean(this.checkpointDeltaStore ?? this.checkpointStore);
  }

  private async loadActiveCheckpoint(key: string): Promise<UploadCheckpointRecord | null> {
    if (this.checkpointDeltaStore) return this.checkpointDeltaStore.loadCheckpoint(key);
    if (this.checkpointStore) return this.checkpointStore.loadCheckpoint(key);
    return null;
  }

  private async clearActiveCheckpoint(key: string): Promise<void> {
    if (this.checkpointDeltaStore) {
      await this.checkpointDeltaStore.clearCheckpoint(key);
      return;
    }
    if (this.checkpointStore) await this.checkpointStore.clearCheckpoint(key);
  }

  private async persistCheckpoint(state: UploadRunState): Promise<void> {
    if (this.checkpointDeltaStore) {
      await this.persistCheckpointDelta(state);
      return;
    }
    if (!this.checkpointStore) return;
    const checkpointStore = this.checkpointStore;
    const key = state.request.checkpointKey;
    const record = this.buildRecord(state);
    state.checkpointQueue = state.checkpointQueue.then(() => checkpointStore.saveCheckpoint(key, record));
    try {
      await state.checkpointQueue;
    } catch (error) {
      throw new CheckpointSaveError(error);
    }
  }

  private async persistCheckpointDelta(state: UploadRunState): Promise<void> {
    const deltaStore = this.checkpointDeltaStore!;
    const key = state.request.checkpointKey;
    // Compute the delta inside the serialized queue: concurrent workers must
    // not snapshot the same unpersisted indexes before the first append lands.
    state.checkpointQueue = state.checkpointQueue.then(async () => {
      const newParts = sortedCompleted(state.completedByIndex).filter(
        (part) => !state.persistedIndexes.has(part.partIndex),
      );
      if (newParts.length === 0) return;
      const delta: UploadCheckpointDelta = {
        version: 1,
        checkpointKey: key,
        totalPlainSize: state.request.totalPlainSize,
        partSizeBytes: state.partSizeBytes,
        contentDigest: state.request.contentDigest,
        newParts,
      };
      await deltaStore.appendCheckpointDelta(key, delta);
      for (const part of newParts) state.persistedIndexes.add(part.partIndex);
    });
    try {
      await state.checkpointQueue;
    } catch (error) {
      throw new CheckpointSaveError(error);
    }
  }

  private emitProgress(state: UploadRunState, partIndex?: number): void {
    const onProgress = state.request.onProgress;
    if (!onProgress) return;
    const completedParts = sortedCompleted(state.completedByIndex);
    const progress: UploadProgress = {
      completedParts: completedParts.length,
      totalParts: state.plans.length,
      completedPlainBytes: sumPlainBytes(completedParts),
      totalPlainSize: state.request.totalPlainSize,
    };
    if (partIndex !== undefined) progress.partIndex = partIndex;
    try {
      onProgress(progress);
    } catch {
      // Progress is telemetry; a broken listener must not fail the upload.
    }
  }

  private async sleepWithAbort(state: UploadRunState, ms: number): Promise<void> {
    const signal = state.request.signal;
    if (!signal) {
      await this.sleep(ms);
      return;
    }
    if (signal.aborted) throw new UploadCancelledError(sortedCompleted(state.completedByIndex));
    if (typeof signal.addEventListener !== 'function') {
      await this.sleep(ms);
      return;
    }
    if (this.sleepIsInjected) {
      await this.sleepRacingAbort(state, signal, ms);
      return;
    }
    await this.sleepWithTimer(state, signal, ms);
  }

  private async sleepRacingAbort(state: UploadRunState, signal: AbortSignal, ms: number): Promise<void> {
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new UploadCancelledError(sortedCompleted(state.completedByIndex)));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([this.sleep(ms), abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async sleepWithTimer(state: UploadRunState, signal: AbortSignal, ms: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = (): void => {
        if (timer) clearTimeout(timer);
        reject(new UploadCancelledError(sortedCompleted(state.completedByIndex)));
      };
      timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  private retryDelayMs(state: UploadRunState, attempt: number): number {
    const baseDelayMs = clampInteger(state.request.baseDelayMs, DEFAULT_BASE_DELAY_MS, 0, MAX_BASE_DELAY_MS);
    const exponentialDelay = baseDelayMs * 2 ** (attempt - 1);
    const cappedDelay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);
    const sample = this.random();
    if (!Number.isFinite(sample)) return cappedDelay;
    const boundedSample = Math.min(1, Math.max(0, sample));
    return cappedDelay + Math.floor(boundedSample * RETRY_JITTER_MS);
  }

  private async throwCancelled(state: UploadRunState): Promise<never> {
    const completedParts = sortedCompleted(state.completedByIndex);
    if (this.deleter && completedParts.length > 0) {
      await this.deleteCompletedParts(state, completedParts);
    }
    if (completedParts.length === 0) await this.clearCheckpointBestEffort(state);
    throw new UploadCancelledError(completedParts);
  }

  private async deleteCompletedParts(state: UploadRunState, completedParts: CompletedPart[]): Promise<void> {
    try {
      await this.deleter!.deleteParts(completedParts);
    } catch (rollbackError) {
      throw new UploadCancelledError(completedParts, rollbackError);
    }
    try {
      await this.clearCheckpointIfPresent(state);
    } catch (clearError) {
      throw new UploadCancelledError(completedParts, clearError);
    }
  }

  private async clearCheckpointIfPresent(state: UploadRunState): Promise<void> {
    await this.clearActiveCheckpoint(state.request.checkpointKey);
  }

  private async clearCheckpointBestEffort(state: UploadRunState): Promise<void> {
    try {
      await this.clearCheckpointIfPresent(state);
    } catch {
      // Nothing was sent; a stuck checkpoint is overwritten on the next run.
    }
  }

  private async clearCheckpointOnSuccess(state: UploadRunState): Promise<void> {
    if (!this.hasActiveCheckpointStore()) return;
    try {
      await this.clearActiveCheckpoint(state.request.checkpointKey);
    } catch (error) {
      throw new UploadFailedError('Upload enviado, mas o checkpoint nao foi limpo.', {
        cause: error,
        failedPartIndex: -1,
        completedParts: sortedCompleted(state.completedByIndex),
      });
    }
  }

  private buildFailureError(state: UploadRunState): UploadFailedError {
    const failure = state.failure!;
    return new UploadFailedError('Falha no upload da parte ' + failure.failedPartIndex + '.', {
      cause: failure.error,
      failedPartIndex: failure.failedPartIndex,
      completedParts: sortedCompleted(state.completedByIndex),
    });
  }

  private buildResult(state: UploadRunState, elapsedMs: number): UploadCoreResult {
    const parts = sortedCompleted(state.completedByIndex);
    const throughputBytesPerSecond = elapsedMs > 0
      ? state.request.totalPlainSize / (elapsedMs / 1000)
      : 0;
    return {
      checkpointKey: state.request.checkpointKey,
      totalPlainSize: state.request.totalPlainSize,
      partSizeBytes: state.partSizeBytes,
      parts,
      resumedParts: state.resumedCount,
      sentParts: parts.length - state.resumedCount,
      retries: state.retries,
      elapsedMs,
      throughputBytesPerSecond,
    };
  }
}