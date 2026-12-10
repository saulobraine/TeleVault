'use strict';
/**
 * GUI-free command core for bidirectional sync and download (CLI track).
 *
 * This module owns no transport, profile, Electron or bootstrap logic: every
 * effect goes through the injected SyncCoreRuntime (the existing
 * SyncJobService/headless-runtime surface) and the fail-closed proof ports in
 * SyncCoreDeps. previewDryRun is pure classification and never mutates state;
 * preview only registers an in-memory, one-shot plan. Conflicts are always
 * returned as first-class items, never filtered away. Downloading bytes
 * (hydration) requires the literal boolean true; cloud-to-local sync without
 * it stays metadata/placeholder-only through preview/start.
 *
 * Wiring point (entrypoint/headless owners): construct with
 * `new SyncCore({ runtime, probeRootSafety })` where `runtime` is the
 * SyncJobService-backed (or headless) runtime bound to the requested
 * SyncRoot, and `probeRootSafety` resolves only 'safe-local' for a proven
 * ordinary local root. The current trimmed headless preview (planId/revision
 * only, no plan) and the absent currentRemoteVersion() probe must be exposed
 * by that runtime for start() to pass its fail-closed remote-version gate;
 * until then start() blocks by design and preview remains available.
 */
import * as path from 'node:path';
import type {
  SyncJobDryRunItem,
  SyncJobDryRunResult,
  SyncJobPreview,
  SyncJobPreviewResult,
  SyncJobSnapshot,
  SyncJobStartResult,
} from '../cfapi/sync-jobs';
import type {
  SyncPlan,
  SyncPlanDirection,
  SyncPlanRequest,
  SyncPlanScope,
} from '../cfapi/sync-planner';

export type SyncCoreRootSafety = 'safe-local' | 'cloud-files' | 'unknown';
export type SyncCoreRemoteVersionToken = string | number;

/** Minimal job runtime this core drives; the real SyncJobService surface satisfies it via a thin adapter. */
export interface SyncCoreRuntime {
  readonly syncRootPath: string;
  previewDryRun(request: SyncPlanRequest): Promise<SyncJobDryRunResult>;
  preview(request: SyncPlanRequest): Promise<SyncJobPreviewResult>;
  start(planId: string, planRevision: number): Promise<SyncJobStartResult>;
  getStatus(jobId: string): SyncJobSnapshot | null;
  cancel(jobId: string): SyncJobSnapshot | null;
  /** Current proven remote version token (e.g. remote index revision); absent means start() fails closed. */
  currentRemoteVersion?(): Promise<SyncCoreRemoteVersionToken | null>;
  finalize?(): Promise<unknown>;
  close(): Promise<void>;
}

export interface SyncCoreDeps {
  readonly runtime: SyncCoreRuntime;
  /** Must resolve exactly 'safe-local'; missing, throwing or any other value blocks every command. */
  readonly probeRootSafety?: (syncRootPath: string) => Promise<SyncCoreRootSafety>;
  /** Daily-log sink for named publish lines (statuses/codes only, no content). */
  readonly log?: (line: string) => void;
  /** Fallback current-remote-version proof when the runtime does not expose one. */
  readonly currentRemoteVersion?: () => Promise<SyncCoreRemoteVersionToken | null>;
  readonly now?: () => number;
}

export interface SyncCorePreviewInput {
  readonly syncRoot: string;
  readonly direction: SyncPlanDirection;
  readonly scope: SyncPlanScope;
  readonly hydrate?: boolean;
}

export interface SyncCoreDownloadInput {
  readonly syncRoot: string;
  readonly scope: SyncPlanScope;
  readonly hydrate?: boolean;
}

export interface SyncCoreClassifiableItem {
  readonly path: string;
  readonly status: string;
  readonly reason: string;
}

export interface SyncCoreDryRunResult {
  readonly status: 'ready';
  readonly items: readonly SyncJobDryRunItem[];
  readonly conflicts: readonly SyncCoreClassifiableItem[];
}

export type SyncCorePreviewResult = SyncJobPreview & {
  readonly conflicts: readonly SyncCoreClassifiableItem[];
};

export interface SyncCoreDownloadResult {
  readonly planId: string;
  readonly planRevision: number;
  readonly started: SyncJobStartResult;
}

export class SyncCoreBlockedError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message || code);
    this.name = 'SyncCoreBlockedError';
    this.code = code;
  }
}

interface StoredSyncCorePlan {
  readonly preview: SyncJobPreview;
  readonly plan: SyncPlan;
}

// ponytail: ceiling mirrors the SyncJobService default remembered-plan cap (32) and
// its lazy expiry trim; raise via constructor deps if a long-lived host needs more.
const MAX_REMEMBERED_PLANS = 32;

function blocked(code: string): SyncCoreBlockedError {
  return new SyncCoreBlockedError(code);
}

function sanitizedCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const codeValue = (error as { code?: unknown }).code;
  if (typeof codeValue !== 'string') return null;
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(codeValue)) return null;
  return codeValue;
}

function kebabTokenMessageOf(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(error.message)) return null;
  return error.message;
}

/**
 * Re-expresses a known runtime failure as a typed SyncCoreBlockedError whose
 * visible message is only the stable code — raw exception text (paths,
 * secrets, addresses) never crosses the core boundary. A bare kebab-token
 * message is itself a code and is preserved as one. Planner input errors
 * keep their authored message: sync-planner messages are fixed constants with
 * no interpolated paths or values.
 */
function asSyncCoreBlocked(error: unknown, fallbackCode: string): SyncCoreBlockedError {
  if (error instanceof SyncCoreBlockedError) return error;
  if (error instanceof Error && error.name === 'SyncPlanInputError') {
    return new SyncCoreBlockedError('invalid-sync-plan', error.message);
  }
  if (error instanceof Error && error.name === 'SyncJobBusyError') return blocked('sync-root-busy');
  return blocked(sanitizedCodeOf(error) ?? kebabTokenMessageOf(error) ?? fallbackCode);
}

function assertRuntimeComplete(runtime: SyncCoreRuntime | undefined): void {
  if (!runtime || typeof runtime.syncRootPath !== 'string' || !runtime.syncRootPath.trim()) {
    throw blocked('runtime-unavailable');
  }
  const requiredMethods = ['previewDryRun', 'preview', 'start', 'getStatus', 'cancel', 'close'] as const;
  for (const methodName of requiredMethods) {
    if (typeof runtime[methodName] !== 'function') throw blocked('runtime-unavailable');
  }
}

function comparableRootPath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertRootBinding(runtime: SyncCoreRuntime, syncRoot: string): void {
  if (typeof syncRoot !== 'string' || !syncRoot.trim()) throw blocked('sync-root-mismatch');
  if (comparableRootPath(runtime.syncRootPath) !== comparableRootPath(syncRoot)) {
    throw blocked('sync-root-mismatch');
  }
}

function conflictsOfItems(items: readonly SyncCoreClassifiableItem[]): SyncCoreClassifiableItem[] {
  return items
    .filter((item) => item.status === 'conflict')
    .map((item) => ({ path: item.path, status: item.status, reason: item.reason }));
}

function isProvenToken(token: SyncCoreRemoteVersionToken | null | undefined): token is SyncCoreRemoteVersionToken {
  if (typeof token === 'string') return token.length > 0;
  return typeof token === 'number' && Number.isFinite(token);
}

function normalizeRequest(input: SyncCorePreviewInput): SyncPlanRequest {
  if (input.direction !== 'local-to-cloud' && input.direction !== 'cloud-to-local') {
    throw blocked('invalid-direction');
  }
  const hydrate = input.hydrate === true;
  if (hydrate && input.direction !== 'cloud-to-local') throw blocked('hydrate-requires-cloud-to-local');
  return { direction: input.direction, scope: input.scope, hydrate };
}

function assertPlanProven(plan: SyncPlan): void {
  if (plan.hydrate === true && plan.direction !== 'cloud-to-local') {
    throw blocked('hydrate-requires-cloud-to-local');
  }
  if (!Number.isSafeInteger(plan.indexRevision) || plan.indexRevision < 0) {
    throw blocked('remote-version-not-proven');
  }
  for (const item of plan.items) assertItemRemoteVersionProven(plan, item);
}

function assertItemRemoteVersionProven(plan: SyncPlan, item: SyncPlan['items'][number]): void {
  if (plan.direction !== 'cloud-to-local') return;
  if (item.status !== 'download-placeholder-eligible') return;
  if (!isProvenToken(item.snapshot.remoteVersion)) throw blocked('remote-version-not-proven');
}

/** Command core: preview, start, status, cancel and gated download over an injected job runtime. */
export class SyncCore {
  private readonly _deps: SyncCoreDeps;
  private readonly _plans = new Map<string, StoredSyncCorePlan>();
  private readonly _startsInFlight = new Set<string>();
  private readonly _cancelledStarts = new Set<string>();
  private _closed = false;

  constructor(deps: SyncCoreDeps) {
    assertRuntimeComplete(deps?.runtime);
    this._deps = deps;
  }

  /** Pure classification: allocates no plan, starts no job and mutates no state. */
  async previewDryRun(input: SyncCorePreviewInput): Promise<SyncCoreDryRunResult> {
    assertRootBinding(this._deps.runtime, input.syncRoot);
    const request = normalizeRequest(input);
    await this._assertSafeLocal(input.syncRoot);
    let result: SyncJobDryRunResult;
    try {
      result = await this._deps.runtime.previewDryRun(request);
    } catch (error) {
      throw asSyncCoreBlocked(error, 'preview-failed');
    }
    if (result.status === 'busy') throw blocked('sync-root-busy');
    return { status: 'ready', items: result.items, conflicts: conflictsOfItems(result.items) };
  }

  /** Executable preview: registers a one-shot proven plan for start(); conflicts stay visible. */
  async preview(input: SyncCorePreviewInput): Promise<SyncCorePreviewResult> {
    assertRootBinding(this._deps.runtime, input.syncRoot);
    const request = normalizeRequest(input);
    await this._assertSafeLocal(input.syncRoot);
    let result: SyncJobPreviewResult;
    try {
      result = await this._deps.runtime.preview(request);
    } catch (error) {
      throw asSyncCoreBlocked(error, 'preview-failed');
    }
    if (result.status === 'busy') throw blocked('sync-root-busy');
    assertPlanProven(result.plan);
    this._pruneRememberedPlans();
    this._plans.set(result.planId, { preview: result, plan: result.plan });
    return { ...result, conflicts: conflictsOfItems(result.plan.items) };
  }

  /** Starts a registered one-shot plan only with safe-local re-proved and current remote version matching. */
  async start(planId: string, planRevision: number): Promise<SyncJobStartResult> {
    const stored = this._takeRegisteredPlan(planId, planRevision);
    this._startsInFlight.add(planId);
    try {
      await this._assertSafeLocal(stored.plan.syncRootPath);
      this._assertStartNotCancelled(planId);
      assertPlanProven(stored.plan);
      await this._assertCurrentRemoteVersionProven(stored.plan);
      this._assertStartNotCancelled(planId);
      this._assertPlanNotExpired(stored.preview);
      let started: SyncJobStartResult;
      try {
        started = await this._deps.runtime.start(planId, planRevision);
      } catch (error) {
        throw asSyncCoreBlocked(error, 'start-failed');
      }
      if (started.status === 'started' && this._cancelledStarts.has(planId)) {
        try {
          this._deps.runtime.cancel(started.jobId);
        } catch (error) {
          throw asSyncCoreBlocked(error, 'cancel-failed');
        }
      }
      return started;
    } finally {
      this._startsInFlight.delete(planId);
      this._cancelledStarts.delete(planId);
    }
  }

  /**
   * Cancels a start still in flight, before any job exists to cancel by jobId.
   * During the pre-dispatch gates the start aborts with 'start-cancelled';
   * during runtime.start the born job is cancelled as soon as its id exists.
   * Returns false when no start is in flight for the plan.
   */
  cancelStart(planId: string): boolean {
    if (!this._startsInFlight.has(planId)) return false;
    this._cancelledStarts.add(planId);
    return true;
  }

  status(jobId: string): SyncJobSnapshot {
    let snapshot: SyncJobSnapshot | null;
    try {
      snapshot = this._deps.runtime.getStatus(jobId);
    } catch (error) {
      throw asSyncCoreBlocked(error, 'status-failed');
    }
    if (!snapshot) throw blocked('job-not-found');
    return snapshot;
  }

  cancel(jobId: string): SyncJobSnapshot {
    let snapshot: SyncJobSnapshot | null;
    try {
      snapshot = this._deps.runtime.cancel(jobId);
    } catch (error) {
      throw asSyncCoreBlocked(error, 'cancel-failed');
    }
    if (!snapshot) throw blocked('job-not-found');
    return snapshot;
  }

  /** Byte download/hydration command: denied unless hydrate is the literal boolean true. */
  async download(input: SyncCoreDownloadInput): Promise<SyncCoreDownloadResult> {
    if (input.hydrate !== true) throw blocked('hydrate-explicit-required');
    const preview = await this.preview({
      syncRoot: input.syncRoot, direction: 'cloud-to-local', scope: input.scope, hydrate: true,
    });
    const started = await this.start(preview.planId, preview.planRevision);
    return { planId: preview.planId, planRevision: preview.planRevision, started };
  }

  async finalize(): Promise<unknown> {
    if (typeof this._deps.runtime.finalize !== 'function') {
      this._deps.log?.('[sync] publish-unavailable');
      throw blocked('finalize-unavailable');
    }
    try {
      const published = await this._deps.runtime.finalize();
      const status = (published as { status?: unknown } | null)?.status;
      this._deps.log?.(`[sync] publish status=${typeof status === 'string' ? status : 'unknown'}`);
      return published;
    } catch (error) {
      this._deps.log?.(`[sync] publish-failed code=${asSyncCoreBlocked(error, 'finalize-failed').code}`);
      throw asSyncCoreBlocked(error, 'finalize-failed');
    }
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    try {
      await this._deps.runtime.close();
    } catch (error) {
      throw asSyncCoreBlocked(error, 'close-failed');
    }
  }

  private _pruneRememberedPlans(): void {
    const now = (this._deps.now ?? Date.now)();
    for (const [planId, stored] of this._plans) {
      if (stored.preview.expiresAt <= now) this._plans.delete(planId);
    }
    while (this._plans.size >= MAX_REMEMBERED_PLANS) {
      const oldestPlanId = this._plans.keys().next().value!;
      this._plans.delete(oldestPlanId);
    }
  }

  private _takeRegisteredPlan(planId: string, planRevision: number): StoredSyncCorePlan {
    const stored = this._plans.get(planId);
    if (!stored) throw blocked('preview-expired-or-unknown');
    if (stored.preview.planRevision !== planRevision) throw blocked('preview-expired-or-unknown');
    this._plans.delete(planId);
    this._assertPlanNotExpired(stored.preview);
    return stored;
  }

  private _assertPlanNotExpired(preview: SyncJobPreview): void {
    if (preview.expiresAt <= (this._deps.now ?? Date.now)()) {
      throw blocked('preview-expired-or-unknown');
    }
  }

  private _assertStartNotCancelled(planId: string): void {
    if (this._cancelledStarts.has(planId)) throw blocked('start-cancelled');
  }

  private async _assertSafeLocal(syncRootPath: string): Promise<void> {
    const probeRootSafety = this._deps.probeRootSafety;
    if (typeof probeRootSafety !== 'function') {
      this._deps.log?.('[profile] sync-root probe missing: blocked sync-root-not-safe-local');
      throw blocked('sync-root-not-safe-local');
    }
    let safety: SyncCoreRootSafety;
    try {
      safety = await probeRootSafety(syncRootPath);
    } catch {
      this._deps.log?.('[profile] sync-root probe threw: blocked sync-root-not-safe-local');
      throw blocked('sync-root-not-safe-local');
    }
    if (safety !== 'safe-local') {
      this._deps.log?.(`[profile] sync-root not safe-local (${String(safety)}): blocked`);
      throw blocked('sync-root-not-safe-local');
    }
  }

  private async _assertCurrentRemoteVersionProven(plan: SyncPlan): Promise<void> {
    const token = await this._resolveCurrentRemoteVersion();
    if (!isProvenToken(token)) throw blocked('remote-version-not-proven');
    if (String(token) !== String(plan.indexRevision)) throw blocked('remote-version-changed');
  }

  private async _resolveCurrentRemoteVersion(): Promise<SyncCoreRemoteVersionToken | null> {
    const runtimeProbe = this._deps.runtime.currentRemoteVersion;
    const injectedProbe = typeof runtimeProbe === 'function'
      ? () => runtimeProbe.call(this._deps.runtime)
      : this._deps.currentRemoteVersion;
    if (typeof injectedProbe !== 'function') return null;
    try {
      return await injectedProbe();
    } catch (error) {
      throw asSyncCoreBlocked(error, 'remote-version-not-proven');
    }
  }
}

export function createSyncCore(deps: SyncCoreDeps): SyncCore {
  return new SyncCore(deps);
}
