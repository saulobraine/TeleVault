'use strict';

import { randomUUID } from 'node:crypto';
import type { LocalEventKind } from './sync-bridge';
import {
  createSyncPlan,
  revalidateSyncPlan,
  type SyncMetadataProbe,
  type SyncPlan,
  type SyncPlanDirection,
  type SyncPlanItem,
  type SyncPlanRequest,
  type SyncPlanScope,
  type SyncPlannerSnapshot,
} from './sync-planner';

export type SyncJobState = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'partial' | 'failed';
export type SyncJobItemState =
  | 'queued' | 'running' | 'retrying' | 'done' | 'placeholder-created'
  | 'unchanged' | 'conflict' | 'skipped-unknown' | 'vanished'
  | 'hydrate-explicit-only' | 'failed' | 'cancelled';

export interface SyncJobProgressItem {
  readonly path: string;
  readonly direction: SyncPlanDirection;
  readonly planStatus: SyncPlanItem['status'];
  readonly state: SyncJobItemState;
  readonly reason: string;
  readonly attempts: number;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  readonly error?: string;
}

export interface SyncJobSnapshot {
  readonly jobId: string;
  readonly planId: string;
  readonly planRevision: number;
  readonly direction: SyncPlanDirection;
  readonly scope: SyncPlan['scope'];
  readonly state: SyncJobState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly currentPath: string | null;
  readonly totalItems: number;
  readonly finishedItems: number;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  readonly stalePaths: readonly string[];
  readonly items: readonly SyncJobProgressItem[];
  readonly error?: string;
}

export interface SyncJobDryRunItem {
  readonly path: string;
  readonly status: SyncPlanItem['status'];
  readonly reason: string;
}

export interface SyncJobDryRunPreview {
  readonly status: 'ready';
  readonly items: readonly SyncJobDryRunItem[];
}

export interface SyncJobPreview {
  readonly status: 'ready';
  readonly planId: string;
  readonly planRevision: number;
  readonly expiresAt: number;
  readonly direction: SyncPlanDirection;
  readonly scope: SyncPlan['scope'];
  readonly hydrate: boolean;
  readonly eligibleItems: number;
  readonly eligibleBytes: number;
  /** D1: any conflict blocks publication for the complete requested scope. */
  readonly blockedByConflicts: boolean;
  readonly plan: SyncPlan;
}

export type SyncJobPreviewResult = SyncJobPreview | { readonly status: 'busy' };
export type SyncJobDryRunResult = SyncJobDryRunPreview | { readonly status: 'busy' };
export type SyncJobStartResult =
  | { readonly status: 'started'; readonly jobId: string }
  | { readonly status: 'busy'; readonly activeJobId?: string }
  | { readonly status: 'failed'; readonly jobId?: string; readonly error: string; readonly stalePaths?: readonly string[] };

export interface SyncJobOperationResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly conflict?: boolean;
}

export interface SyncJobUploadProgress {
  /** Fraction of this file's plaintext bytes sent, in [0,1]. */
  readonly fraction: number;
}

export class SyncJobBusyError extends Error {
  constructor() {
    super('SyncRoot is busy with another scan or job.');
    this.name = 'SyncJobBusyError';
  }
}

export class SyncPausedError extends Error {
  readonly code = 'sync-paused';
  constructor() {
    super('Sincronização pausada. Retome para abrir novos jobs.');
    this.name = 'SyncPausedError';
  }
}

export interface SyncJobServiceAdapters {
  readonly getSnapshot: (request: SyncPlanRequest, dryRun?: boolean) => Promise<SyncPlannerSnapshot>;
  /** Must recheck exists:true/isPlaceholder:false immediately before normal lifecycle dispatch. */
  readonly uploadLocal: (relativePath: string, kind: Extract<LocalEventKind, 'create' | 'change'>, expectedIndexVersion: string | null) => Promise<SyncJobOperationResult>;
  readonly hasPendingLocalUpload?: (relativePath: string) => boolean;
  readonly retryLocalUpload?: (relativePath: string) => Promise<SyncJobOperationResult>;
  readonly getPlaceholder: (relativePath: string) => Promise<SyncMetadataProbe | null>;
  /** Present only when the provider has an atomic no-overwrite placeholder-create implementation. */
  readonly materializePlaceholder?: (relativePath: string) => Promise<void>;
  /** Uses the CFAPI hydrate command; this is called only when request.hydrate === true. */
  readonly hydratePlaceholder: (relativePath: string) => Promise<void>;
  readonly getUploadProgress?: (relativePath: string) => Promise<SyncJobUploadProgress | null>;
  /** Maximum number of items a job may process concurrently. Defaults to one for standalone adapters. */
  readonly getMaxConcurrent?: () => number;
  /** Global pause gate for opening jobs; absent/false keeps current flow. */
  readonly isSyncPaused?: () => boolean;
  /** Per-item sync outcome for the coordinator folder-error registry; a null token means success. */
  readonly onFolderItemOutcome?: (itemPath: string, errorToken: string | null) => void;
  readonly onUpdate?: (job: SyncJobSnapshot) => void;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly previewTtlMs?: number;
  readonly maxRememberedPlans?: number;
  readonly maxRememberedJobs?: number;
  /** Daily-log sink for named sync lifecycle lines (sizes/codes only, no content). */
  readonly log?: (line: string) => void;
}

interface StoredPlan {
  readonly preview: SyncJobPreview;
  readonly plan: SyncPlan;
}

interface MutableJobItem {
  path: string;
  direction: SyncPlanDirection;
  planStatus: SyncPlanItem['status'];
  state: SyncJobItemState;
  reason: string;
  attempts: number;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
}

interface MutableJob {
  jobId: string;
  planId: string;
  planRevision: number;
  direction: SyncPlanDirection;
  scope: SyncPlan['scope'];
  state: SyncJobState;
  createdAt: number;
  updatedAt: number;
  currentPath: string | null;
  stalePaths: string[];
  items: MutableJobItem[];
  error?: string;
  cancelRequested: boolean;
  runPromise: Promise<void> | null;
  /** Coalesced-snapshot delivery state (see _touch): latest dirty revision awaiting the microtask drain. */
  pendingSnapshotRevision: number;
  scheduledSnapshotRevision: number;
  deliveredSnapshotRevision: number;
  snapshotRevision: number;
  flushingSnapshot: boolean;
}

const DEFAULT_PREVIEW_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_PLANS = 32;
const DEFAULT_MAX_JOBS = 32;
const MAX_LOCAL_JOB_RETRIES = 2;
const TERMINAL_ITEM_STATES = new Set<SyncJobItemState>([
  'done', 'placeholder-created', 'unchanged', 'conflict', 'skipped-unknown',
  'vanished', 'hydrate-explicit-only', 'failed', 'cancelled',
]);
const ELIGIBLE_STATUSES = new Set<SyncPlanItem['status']>(['upload-eligible', 'download-placeholder-eligible']);

function cloneScope(scope: SyncPlan['scope']): SyncPlan['scope'] {
  return scope.kind === 'all' ? { kind: 'all' } : { kind: 'selected', paths: [...(scope.paths || [])] };
}

function isTerminalJob(state: SyncJobState): boolean {
  return state === 'cancelled' || state === 'completed' || state === 'partial' || state === 'failed';
}

function isSuccessfulItemState(state: MutableJobItem['state']): boolean {
  return state === 'done' || state === 'placeholder-created' || state === 'unchanged';
}

function safeErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || (error instanceof Error ? error.name : 'Error');
}

/** Preserves a typed result code token; human sentences keep the generic Error marker. */
function typedResultCode(errorText: string | undefined): string {
  if (typeof errorText !== 'string') return 'Error';
  if (!/^[A-Za-z0-9_.-]+$/.test(errorText)) return 'Error';
  return errorText.slice(0, 48);
}

/** In-memory, single-runner job orchestration. All operations are injected and testable without I/O. */
/** Per-run revalidation cache; see _revalidatePlannedItem for the reuse rule. */
interface RunRevalidationState {
  readonly expectedByPath: ReadonlyMap<string, SyncPlanItem>;
  readonly eligiblePaths: readonly string[];
  capturedSnapshot: SyncPlannerSnapshot | null;
  actualByPath: ReadonlyMap<string, SyncPlanItem> | null;
}

function lowercasePathMap(items: readonly SyncPlanItem[]): ReadonlyMap<string, SyncPlanItem> {
  const byPath = new Map<string, SyncPlanItem>();
  for (const item of items) byPath.set(item.path.toLowerCase(), item);
  return byPath;
}

function revalidationFilterKey(value: string): string {
  // Index-derived entries may carry the canonical leading slash ('/a.txt');
  // local scan entries do not. Strip it so both forms share the planner key.
  const slashed = value.replace(/\\/g, '/').replace(/^\//, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
   * Restricts a fresh snapshot to the eligible paths before planning, so the
   * planner normalizes only those entries instead of the whole index per item.
   * Path identity mirrors the planner keys (separators, win32 case folding).
   */
function filterSnapshotToEligiblePaths(snapshot: SyncPlannerSnapshot, eligiblePaths: readonly string[]): SyncPlannerSnapshot {
  const wanted = new Set(eligiblePaths.map((path) => revalidationFilterKey(path)));
  const keep = <Entry extends { readonly path: string }>(entries: readonly Entry[] | undefined): Entry[] =>
    (entries ?? []).filter((entry) => wanted.has(revalidationFilterKey(entry.path)));
  return {
    syncRootPath: snapshot.syncRootPath,
    indexRevision: snapshot.indexRevision,
    remoteEntries: keep(snapshot.remoteEntries),
    localEntries: keep(snapshot.localEntries),
    localIndexEntries: keep(snapshot.localIndexEntries),
    baseEntries: keep(snapshot.baseEntries),
    probes: (snapshot.probes ?? []).filter((probeEntry) => probeEntry !== null && wanted.has(revalidationFilterKey(probeEntry.path))),
    placeholderCreateAtomic: snapshot.placeholderCreateAtomic,
  };
}

export class SyncJobService {
  private readonly _deps: SyncJobServiceAdapters;
  private readonly _plans = new Map<string, StoredPlan>();
  private readonly _jobs = new Map<string, MutableJob>();
  private readonly _pathLocks = new Set<string>();
  /** SyncRoot snapshots use an exclusive lifecycle scan; uploads remain parallel after each item is validated. */
  private _revalidationTail: Promise<void> = Promise.resolve();
  private _planRevision = 0;
  private _activeJobId: string | null = null;
  private _starting = false;
  private _stopping = false;

  constructor(deps: SyncJobServiceAdapters) {
    this._deps = deps;
  }

  private _log(line: string): void {
    try {
      this._deps.log?.(line);
    } catch {
      // Logging must never fail the sync it describes.
    }
  }

  private _notifyPausedScope(scope: SyncPlanRequest['scope']): void {
    if (!this._deps.onFolderItemOutcome) return;
    const paths = scope.kind === 'selected' ? (scope.paths || []) : ['/'];
    for (const itemPath of paths) this._deps.onFolderItemOutcome(itemPath, 'sync-paused');
  }

  async preview(request: SyncPlanRequest): Promise<SyncJobPreviewResult> {
    if (this._deps.isSyncPaused?.()) {
      this._notifyPausedScope(request.scope);
      throw new SyncPausedError();
    }
    if (this._stopping || this._starting) return { status: 'busy' };
    let snapshot: SyncPlannerSnapshot;
    try {
      snapshot = await this._deps.getSnapshot(request);
    } catch (error) {
      if (safeErrorCode(error) === 'SyncJobBusyError') return { status: 'busy' };
      throw error;
    }
    const plan = createSyncPlan(snapshot, request);
    const now = (this._deps.now ?? Date.now)();
    const planId = (this._deps.newId ?? randomUUID)();
    const planRevision = ++this._planRevision;
    const expiresAt = now + Math.max(1000, Math.floor(this._deps.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS));
    const eligible = plan.items.filter((item) => ELIGIBLE_STATUSES.has(item.status));
    const eligibleBytes = eligible.reduce((sum, item) => {
      if (plan.direction === 'cloud-to-local' && !plan.hydrate) return sum;
      return sum + (item.size ?? 0);
    }, 0);
    const blockedByConflicts = plan.items.some((item) => item.status === 'conflict');
    const preview: SyncJobPreview = {
      status: 'ready', planId, planRevision, expiresAt,
      direction: plan.direction, scope: cloneScope(plan.scope), hydrate: plan.hydrate,
      eligibleItems: eligible.length, eligibleBytes, blockedByConflicts, plan,
    };
    this._plans.set(planId, { preview, plan });
    this._trimPlans();
    return preview;
  }

  /** Read-only path classification: does not allocate a plan id or store anything for start(). */
  async previewDryRun(request: SyncPlanRequest): Promise<SyncJobDryRunResult> {
    if (this._stopping || this._starting || this._activeJobId) return { status: 'busy' };
    let snapshot: SyncPlannerSnapshot;
    try {
      snapshot = await this._deps.getSnapshot(request, true);
    } catch (error) {
      if (safeErrorCode(error) === 'SyncJobBusyError') return { status: 'busy' };
      throw error;
    }
    const plan = createSyncPlan(snapshot, request);
    return {
      status: 'ready',
      items: plan.items.map(({ path, status, reason }) => ({ path, status, reason })),
    };
  }

  async start(planId: string, planRevision: number): Promise<SyncJobStartResult> {
    if (this._stopping || this._starting || this._activeJobId) {
      return { status: 'busy', ...(this._activeJobId ? { activeJobId: this._activeJobId } : {}) };
    }
    if (this._deps.isSyncPaused?.()) throw new SyncPausedError();
    const stored = this._plans.get(planId);
    if (!stored || stored.preview.planRevision !== planRevision || stored.preview.expiresAt <= (this._deps.now ?? Date.now)()) {
      return { status: 'failed', error: 'preview-expired-or-unknown' };
    }
    const conflictPaths = stored.plan.items.filter((item) => item.status === 'conflict').map((item) => item.path);
    if (conflictPaths.length > 0) {
      return { status: 'failed', error: 'scope-blocked-by-conflicts', stalePaths: conflictPaths };
    }

    this._starting = true;
    try {
      const current = await this._deps.getSnapshot({
        direction: stored.plan.direction,
        scope: stored.plan.scope,
        hydrate: stored.plan.hydrate,
      });
      const validation = revalidateSyncPlan(stored.plan, current);
      const job = this._createJob(stored.preview);
      this._jobs.set(job.jobId, job);
      if (!validation.valid) {
        job.state = 'failed';
        job.error = `preview-stale:${validation.reason || 'snapshot-changed'}`;
        job.stalePaths = [...validation.stalePaths];
        for (const item of job.items) if (item.state === 'queued') { item.state = 'failed'; item.error = 'preview-stale'; }
        this._touch(job);
        return { status: 'failed', jobId: job.jobId, error: job.error, stalePaths: job.stalePaths };
      }
      this._activeJobId = job.jobId;
      job.state = 'queued';
      this._touch(job);
      job.runPromise = this._run(job, stored.plan).finally(() => {
        if (this._activeJobId === job.jobId) this._activeJobId = null;
        job.runPromise = null;
        this._trimJobs();
      });
      return { status: 'started', jobId: job.jobId };
    } catch (error) {
      if (safeErrorCode(error) === 'SyncJobBusyError') return { status: 'busy' };
      return { status: 'failed', error: `snapshot-failed:${safeErrorCode(error)}` };
    } finally {
      this._starting = false;
    }
  }

  getStatus(jobId: string): SyncJobSnapshot | null {
    const job = this._jobs.get(jobId);
    return job ? this._snapshot(job) : null;
  }

  cancel(jobId: string): SyncJobSnapshot | null {
    const job = this._jobs.get(jobId);
    if (!job) return null;
    if (isTerminalJob(job.state)) return this._snapshot(job);
    job.cancelRequested = true;
    job.state = job.currentPath ? 'cancelling' : 'cancelled';
    if (job.state === 'cancelled') this._markQueuedCancelled(job);
    this._touch(job);
    return this._snapshot(job);
  }

  /** Called by CfApiRuntime from sidecar hydration progress events. */
  reportHydrationProgress(relativePath: string, bytesDone: number, bytesTotal: number): void {
    const job = this._activeJobId ? this._jobs.get(this._activeJobId) : null;
    if (!job || job.direction !== 'cloud-to-local') return;
    const item = job.items.find((candidate) => candidate.path.toLowerCase() === relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
      && candidate.state === 'running');
    if (!item) return;
    item.bytesTotal = Math.max(item.bytesTotal, Math.max(0, Math.floor(bytesTotal)));
    item.bytesDone = Math.max(item.bytesDone, Math.min(item.bytesTotal, Math.max(0, Math.floor(bytesDone))));
    this._touch(job);
  }

  async shutdown(): Promise<void> {
    this._stopping = true;
    const job = this._activeJobId ? this._jobs.get(this._activeJobId) : null;
    if (!job) return;
    job.cancelRequested = true;
    job.state = 'cancelling';
    this._touch(job);
    await job.runPromise?.catch(() => {});
  }

  private _createJob(preview: SyncJobPreview): MutableJob {
    const now = (this._deps.now ?? Date.now)();
    const plan = preview.plan;
    const items = plan.items.map((item): MutableJobItem => {
      let state: SyncJobItemState = (item.status === 'upload-eligible' || item.status === 'download-placeholder-eligible')
        ? 'queued'
        : item.status;
      if (item.status === 'hydrate-explicit-only') state = 'hydrate-explicit-only';
      const transfersBytes = state === 'queued'
        && (plan.direction === 'local-to-cloud' || plan.hydrate);
      return {
        path: item.path,
        direction: plan.direction,
        planStatus: item.status,
        state,
        reason: item.reason,
        attempts: 0,
        bytesDone: 0,
        bytesTotal: transfersBytes ? (item.size ?? 0) : 0,
      };
    });
    return {
      jobId: (this._deps.newId ?? randomUUID)(),
      planId: preview.planId,
      planRevision: preview.planRevision,
      direction: plan.direction,
      scope: cloneScope(plan.scope),
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      currentPath: null,
      stalePaths: [],
      items,
      cancelRequested: false,
      runPromise: null,
      pendingSnapshotRevision: 0,
      scheduledSnapshotRevision: 0,
      deliveredSnapshotRevision: 0,
      snapshotRevision: 0,
      flushingSnapshot: false,
    };
  }

  private async _run(job: MutableJob, plan: SyncPlan): Promise<void> {
    job.state = job.cancelRequested ? 'cancelling' : 'running';
    const revalidation: RunRevalidationState = {
      expectedByPath: lowercasePathMap(plan.items),
      eligiblePaths: job.items.filter((candidate) => candidate.state === 'queued').map((candidate) => candidate.path),
      capturedSnapshot: null,
      actualByPath: null,
    };
    this._touch(job);
    const eligibleItems = job.items.filter((item) => item.state === 'queued');
    const configured = Number(this._deps.getMaxConcurrent?.() ?? 1);
    const concurrency = Number.isFinite(configured) ? Math.max(1, Math.min(100, Math.floor(configured))) : 1;
    let nextItemIndex = 0;
    const takeNextItem = (): MutableJobItem | null => {
      while (nextItemIndex < eligibleItems.length) {
        const item = eligibleItems[nextItemIndex++];
        if (item.state === 'queued') return item;
      }
      return null;
    };
    await Promise.all(Array.from(
      { length: Math.min(concurrency, Math.max(1, eligibleItems.length)) },
      () => this._runWorker(job, plan, revalidation, takeNextItem),
    ));
    const successes = job.items.filter((item) => isSuccessfulItemState(item.state)).length;
    this._log(`[sync] job-items-done job=${job.jobId} ok=${successes} total=${job.items.length}`);
    if (job.cancelRequested || this._stopping) {
      this._markQueuedCancelled(job);
      job.state = 'cancelled';
    }
    if (!job.cancelRequested && !this._stopping) {
      const failures = job.items.some((item) => item.state === 'failed');
      const skipped = job.items.some((item) => ['conflict', 'skipped-unknown', 'vanished', 'hydrate-explicit-only'].includes(item.state));
      job.state = failures && successes === 0 ? 'failed' : failures || skipped ? 'partial' : 'completed';
    }
    this._touch(job);
  }

  private async _runWorker(job: MutableJob, plan: SyncPlan, revalidation: RunRevalidationState, takeNextItem: () => MutableJobItem | null): Promise<void> {
    while (!job.cancelRequested && !this._stopping) {
      const item = takeNextItem();
      if (!item) return;
      await this._runJobItem(job, item, plan, revalidation);
    }
  }

  private async _runJobItem(job: MutableJob, item: MutableJobItem, plan: SyncPlan, revalidation: RunRevalidationState): Promise<void> {
    const key = item.path.toLowerCase();
    if (this._pathLocks.has(key)) {
      item.state = 'failed';
      item.error = 'path-busy';
      this._touch(job, true);
      return;
    }
    this._pathLocks.add(key);
    item.state = 'running';
    item.attempts = 1;
    this._setCurrentPath(job, item.path);
    this._touch(job);
    this._log(`[sync] item-start job=${job.jobId} path=${item.path} dir=${job.direction}`);
    try {
      if (job.direction === 'local-to-cloud') await this._runLocalUpload(job, item, plan, revalidation);
      if (job.direction !== 'local-to-cloud') await this._runCloudDownload(job, item, plan, revalidation);
    } catch (error) {
      item.state = 'failed';
      item.error = safeErrorCode(error);
      this._log(`[sync] item-failed job=${job.jobId} path=${item.path} error=${item.error}`);
      this._touch(job, true);
    } finally {
      this._pathLocks.delete(key);
      this._setCurrentPath(job, null);
      if (item.state === 'failed') this._deps.onFolderItemOutcome?.(item.path, item.error || 'job-failed');
      if (isSuccessfulItemState(item.state)) this._deps.onFolderItemOutcome?.(item.path, null);
      this._touch(job, TERMINAL_ITEM_STATES.has(item.state));
    }
  }

  private _setCurrentPath(job: MutableJob, path: string | null): void {
    if (path !== null) {
      if (job.currentPath === null) job.currentPath = path;
      return;
    }
    job.currentPath = job.items.find((item) => item.state === 'running' || item.state === 'retrying')?.path || null;
  }

  private async _revalidatePlannedItem(job: MutableJob, item: MutableJobItem, plan: SyncPlan, revalidation: RunRevalidationState): Promise<boolean> {
    const previous = this._revalidationTail;
    let release: () => void = () => {};
    this._revalidationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this._revalidatePlannedItemExclusive(job, item, plan, revalidation);
    } finally {
      release();
    }
  }

  private async _revalidatePlannedItemExclusive(job: MutableJob, item: MutableJobItem, plan: SyncPlan, revalidation: RunRevalidationState): Promise<boolean> {
    // Fresh snapshot per item, so mid-job edits still conflict exactly as before;
    // only the planner normalization is reused, and only while the adapter keeps
    // returning the same snapshot object. A changed object recomputes from a
    // snapshot filtered to the eligible paths, never from the whole index.
    const request: SyncPlanRequest = {
      direction: job.direction,
      scope: { kind: 'selected', paths: [...revalidation.eligiblePaths] },
      hydrate: plan.hydrate,
    };
    try {
      const snapshot = await this._deps.getSnapshot(request);
      if (snapshot !== revalidation.capturedSnapshot) {
        const currentPlan = createSyncPlan(filterSnapshotToEligiblePaths(snapshot, revalidation.eligiblePaths), request);
        revalidation.capturedSnapshot = snapshot;
        revalidation.actualByPath = lowercasePathMap(currentPlan.items);
      }
    } catch (error) {
      item.state = safeErrorCode(error) === 'SyncJobBusyError' ? 'failed' : 'skipped-unknown';
      item.error = `item-revalidation-${safeErrorCode(error)}`;
      item.reason = 'snapshot-could-not-be-revalidated';
      this._touch(job);
      return false;
    }
    const expected = revalidation.expectedByPath.get(item.path.toLowerCase());
    const actual = revalidation.actualByPath?.get(item.path.toLowerCase());
    if (!expected || !actual) {
      item.state = 'vanished';
      item.reason = 'item-missing-from-current-snapshot';
      this._touch(job);
      return false;
    }
    if (actual.status === 'unchanged') {
      item.state = 'unchanged';
      item.reason = 'item-became-unchanged-after-preview';
      item.bytesDone = 0;
      item.bytesTotal = 0;
      this._touch(job);
      return false;
    }
    const sameSnapshot = actual.snapshot.remoteFingerprint === expected.snapshot.remoteFingerprint
      && actual.snapshot.remoteVersion === expected.snapshot.remoteVersion
      && actual.snapshot.localIndexVersion === expected.snapshot.localIndexVersion
      && actual.snapshot.localFingerprint === expected.snapshot.localFingerprint
      && actual.snapshot.baseFingerprint === expected.snapshot.baseFingerprint
      && actual.snapshot.probe === expected.snapshot.probe;
    if (!sameSnapshot || actual.status !== item.planStatus) {
      let nextState: SyncJobItemState = 'conflict';
      if (actual.status === 'vanished') nextState = 'vanished';
      if (actual.status === 'skipped-unknown') nextState = 'skipped-unknown';
      if (actual.status === 'hydrate-explicit-only') nextState = 'hydrate-explicit-only';
      item.state = nextState;
      item.reason = 'snapshot-changed-after-preview';
      this._touch(job);
      return false;
    }
    return true;
  }

  private async _runLocalUpload(job: MutableJob, item: MutableJobItem, plan: SyncPlan, revalidation: RunRevalidationState): Promise<void> {
    if (!await this._revalidatePlannedItem(job, item, plan, revalidation)) return;
    const probe = await this._deps.getPlaceholder(item.path);
    if (!probe || probe.exists !== true || probe.isPlaceholder !== false) {
      item.state = probe?.exists === false ? 'vanished' : 'skipped-unknown';
      item.reason = probe?.exists === false ? 'local-path-vanished-before-upload' : 'ordinary-local-proof-lost';
      return;
    }
    const planItem = revalidation.expectedByPath.get(item.path.toLowerCase());
    if (!planItem) {
      item.state = 'conflict';
      item.reason = 'plan-item-missing-before-upload';
      return;
    }
    const kind: Extract<LocalEventKind, 'create' | 'change'> = planItem.snapshot.remoteVersion !== null ? 'change' : 'create';
    const expectedIndexVersion = planItem.snapshot.localIndexVersion;
    let result = await this._dispatchLocalWithProgress(item, kind, expectedIndexVersion);
    let retries = 0;
    while (!result.ok && retries < MAX_LOCAL_JOB_RETRIES
      && this._deps.hasPendingLocalUpload?.(item.path)
      && this._deps.retryLocalUpload) {
      if (job.cancelRequested || this._stopping) {
        item.state = 'cancelled';
        item.reason = 'cancelled-with-normal-lifecycle-retry-pending';
        return;
      }
      retries++;
      item.attempts++;
      item.state = 'retrying';
      this._touch(job);
      result = await this._deps.retryLocalUpload(item.path);
    }
    if (!result.ok && result.conflict) {
      item.state = 'conflict';
      item.reason = result.error || 'remote-version-conflict-at-put-commit';
      return;
    }
    if (!result.ok) {
      item.state = 'failed';
      item.error = typedResultCode(result.error);
      return;
    }
    item.state = 'done';
    item.bytesDone = item.bytesTotal;
  }

  private async _dispatchLocalWithProgress(
    item: MutableJobItem,
    kind: Extract<LocalEventKind, 'create' | 'change'>,
    expectedIndexVersion: string | null,
  ): Promise<SyncJobOperationResult> {
    let settled = false;
    let result: SyncJobOperationResult | null = null;
    let thrown: unknown;
    const promise = this._deps.uploadLocal(item.path, kind, expectedIndexVersion).then((value) => {
      result = value;
      settled = true;
    }, (error) => {
      thrown = error;
      settled = true;
    });
    while (!settled) {
      // Poll with a ceiling: awaiting a hung progress dep before the race
      // would strand an already-settled upload unobserved and block cancel
      // terminalization forever. Budget equals one race tick (150ms).
      const progress = this._deps.getUploadProgress
        ? await Promise.race([
            this._deps.getUploadProgress(item.path).catch(() => null),
            delay(150).then(() => null),
          ])
        : null;
      if (!settled && progress && Number.isFinite(progress.fraction)) {
        const fraction = Math.max(0, Math.min(1, progress.fraction));
        item.bytesDone = Math.max(item.bytesDone, Math.floor(item.bytesTotal * fraction));
        const job = this._jobs.get(this._activeJobId || '');
        if (job) this._touch(job);
      }
      await Promise.race([promise, delay(150)]);
    }
    await promise;
    if (thrown) throw thrown;
    return result || { ok: false, error: 'local-upload-no-result' };
  }

  private async _runCloudDownload(job: MutableJob, item: MutableJobItem, plan: SyncPlan, revalidation: RunRevalidationState): Promise<void> {
    if (!await this._revalidatePlannedItem(job, item, plan, revalidation)) return;
    let probe = await this._deps.getPlaceholder(item.path);
    if (!probe || typeof probe.isPlaceholder !== 'boolean') {
      item.state = 'skipped-unknown';
      item.reason = 'placeholder-metadata-unknown-before-create';
      return;
    }
    if (probe.exists === false) {
      if (item.planStatus !== 'download-placeholder-eligible') {
        item.state = 'vanished';
        item.reason = 'absent-path-not-planned-for-materialization';
        return;
      }
      if (!plan.placeholderCreateAtomic || !this._deps.materializePlaceholder) {
        item.state = 'skipped-unknown';
        item.reason = 'atomic-placeholder-create-unavailable';
        return;
      }
      await this._deps.materializePlaceholder(item.path);
      probe = await this._deps.getPlaceholder(item.path);
      if (!probe || probe.exists !== true || probe.isPlaceholder !== true) {
        item.state = probe?.exists === false ? 'vanished' : probe?.exists === true && probe.isPlaceholder === false ? 'conflict' : 'skipped-unknown';
        item.reason = item.state === 'conflict' ? 'ordinary-local-path-appeared-during-materialization' : 'materialized-placeholder-not-confirmed';
        return;
      }
      item.state = 'placeholder-created';
      this._touch(job);
    }
    if (probe.exists === true && probe.isPlaceholder === false) {
      item.state = 'conflict';
      item.reason = 'refuse-to-overwrite-ordinary-local-file';
      return;
    }
    if (probe.exists !== true || probe.isPlaceholder !== true) {
      item.state = 'skipped-unknown';
      item.reason = 'placeholder-state-not-confirmed';
      return;
    }

    if (!plan.hydrate) {
      item.state = 'placeholder-created';
      item.bytesTotal = 0;
      item.bytesDone = 0;
      return;
    }
    if (job.cancelRequested || this._stopping) return;
    probe = await this._deps.getPlaceholder(item.path);
    if (!probe || probe.exists !== true || probe.isPlaceholder !== true) {
      item.state = probe?.exists === false ? 'vanished' : 'skipped-unknown';
      item.reason = 'hydrate-precondition-not-confirmed';
      return;
    }
    if (probe.hydrated === true) {
      item.state = 'done';
      item.bytesDone = item.bytesTotal;
      return;
    }
    if (probe.hydrated !== false) {
      item.state = 'skipped-unknown';
      item.reason = 'placeholder-hydration-state-unknown';
      return;
    }
    await this._deps.hydratePlaceholder(item.path);
    const after = await this._deps.getPlaceholder(item.path);
    if (!after || after.exists !== true || after.isPlaceholder !== true || after.hydrated !== true) {
      item.state = 'failed';
      item.error = 'hydration-not-confirmed';
      return;
    }
    item.state = 'done';
    item.bytesDone = item.bytesTotal;
  }

  private _markQueuedCancelled(job: MutableJob): void {
    for (const item of job.items) if (item.state === 'queued') item.state = 'cancelled';
  }

  private _snapshot(job: MutableJob): SyncJobSnapshot {
    // Single pass: copy each item once while accumulating aggregates, instead
    // of map + filter + 2x reduce over the copy (3 extra O(n) walks/job).
    const sourceItems = job.items;
    const items: SyncJobProgressItem[] = new Array(sourceItems.length);
    let finishedItems = 0;
    let bytesDone = 0;
    let bytesTotal = 0;
    for (let index = 0; index < sourceItems.length; index += 1) {
      const item = sourceItems[index];
      items[index] = { ...item };
      if (TERMINAL_ITEM_STATES.has(item.state)) finishedItems += 1;
      bytesDone += item.bytesDone;
      bytesTotal += item.bytesTotal;
    }
    return {
      jobId: job.jobId,
      planId: job.planId,
      planRevision: job.planRevision,
      direction: job.direction,
      scope: cloneScope(job.scope),
      state: job.state,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      currentPath: job.currentPath,
      totalItems: items.length,
      finishedItems,
      bytesDone,
      bytesTotal,
      stalePaths: [...job.stalePaths],
      items,
      ...(job.error ? { error: job.error } : {}),
    };
  }

  /**
   * Delivers the coalesced snapshot to onUpdate. Intermediate touches within
   * one synchronous turn collapse into a single latest-state delivery on the
   * microtask queue (order is monotonic per job); terminal job states flush
   * synchronously so reentrant listeners (e.g. cancel on last-done) keep firing
   * before the run loop advances. Only the transition that makes an item
   * terminal forces a synchronous flush; later progress touches stay coalesced.
   * A touch issued from inside onUpdate during a flush is likewise delivered
   * synchronously, in revision order. getStatus stays synchronous and always
   * reads live state, never the coalesced delivery.
   * ponytail: microtask window preserves short-lived states (retrying) that a
   * frame/immediate window drops; upgrade only with a listener contract that
   * explicitly tolerates dropped intermediates.
   */
  private _touch(job: MutableJob, forceSynchronous = false): void {
    job.updatedAt = (this._deps.now ?? Date.now)();
    const onUpdate = this._deps.onUpdate;
    if (typeof onUpdate !== 'function') return;
    job.snapshotRevision += 1;
    job.pendingSnapshotRevision = job.snapshotRevision;
    // Flush synchronously when already inside a flush (reentrant touch from
    // onUpdate), when the job reaches a terminal state, or when the caller
    // reports the exact item transition to a terminal state. Listeners that
    // cancel on item-done depend on that transition being delivered before
    // _run advances to the next item; deferring it to a microtask lets the
    // loop park on the next gated upload with cancel never requested.
    // (Regression 39964ea: item-done is non-terminal at job level.)
    if (job.flushingSnapshot || isTerminalJob(job.state) || forceSynchronous) {
      this._flushSnapshot(job);
      return;
    }
    if (job.scheduledSnapshotRevision === job.pendingSnapshotRevision) return;
    const scheduledRevision = job.pendingSnapshotRevision;
    job.scheduledSnapshotRevision = scheduledRevision;
    queueMicrotask(() => {
      if (job.scheduledSnapshotRevision === scheduledRevision) job.scheduledSnapshotRevision = 0;
      this._flushSnapshot(job);
    });
  }

  private _flushSnapshot(job: MutableJob): void {
    const onUpdate = this._deps.onUpdate;
    if (typeof onUpdate !== 'function') return;
    if (job.flushingSnapshot) return;
    if (job.pendingSnapshotRevision <= job.deliveredSnapshotRevision) {
      job.pendingSnapshotRevision = job.deliveredSnapshotRevision;
      return;
    }
    job.flushingSnapshot = true;
    try {
      while (job.pendingSnapshotRevision > job.deliveredSnapshotRevision) {
        const revision = job.pendingSnapshotRevision;
        const snapshot = this._snapshot(job);
        job.deliveredSnapshotRevision = revision;
        try { onUpdate(snapshot); } catch { /* job state must not depend on renderer listeners */ }
      }
    } finally {
      job.flushingSnapshot = false;
    }
  }

  private _trimPlans(): void {
    const max = Math.max(1, Math.floor(this._deps.maxRememberedPlans ?? DEFAULT_MAX_PLANS));
    for (const [id, record] of this._plans) {
      if (record.preview.expiresAt <= (this._deps.now ?? Date.now)()) this._plans.delete(id);
    }
    while (this._plans.size > max) this._plans.delete(this._plans.keys().next().value!);
  }

  private _trimJobs(): void {
    const max = Math.max(1, Math.floor(this._deps.maxRememberedJobs ?? DEFAULT_MAX_JOBS));
    while (this._jobs.size > max) {
      const candidate = [...this._jobs.values()].find((job) => isTerminalJob(job.state) && job.jobId !== this._activeJobId);
      if (!candidate) return;
      this._jobs.delete(candidate.jobId);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
