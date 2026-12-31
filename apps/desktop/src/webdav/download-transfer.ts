// Aggregate WebDAV byte-range requests into one logical download per file.
import type { DriveContext, TransferControl, TransferTracker } from './types';

export const DOWNLOAD_RANGE_AGGREGATION_IDLE_MS = 5_000;

type DownloadContext = Pick<
  DriveContext,
  '_track' | '_untrack' | 'registerTransferControl' | 'onActivity' | 'onTransferComplete' | 'requestCacheReclaim'
>;

interface DownloadSession {
  key: string;
  tracker: TransferTracker;
  total: number;
  intervals: Array<{ start: number; end: number }>;
  activeRequests: number;
  controls: Map<number, TransferControl>;
  nextControlId: number;
  timer: ReturnType<typeof setTimeout> | null;
  failed: Error | null;
  cancelled: boolean;
  paused: boolean;
  finalized: boolean;
}

export interface DownloadTransferHandle {
  tracker: TransferTracker;
  report(start: number, endExclusive: number): void;
  attachControl(control: TransferControl): void;
  finish(error?: Error | null, cancelled?: boolean): void;
}

function mergeInterval(
  intervals: Array<{ start: number; end: number }>,
  next: { start: number; end: number },
): Array<{ start: number; end: number }> {
  const ordered = [...intervals, next].sort((left, right) => left.start - right.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const interval of ordered) {
    const last = merged[merged.length - 1];
    if (!last || interval.start > last.end) {
      merged.push({ ...interval });
      continue;
    }
    last.end = Math.max(last.end, interval.end);
  }
  return merged;
}

function coveredBytes(intervals: Array<{ start: number; end: number }>): number {
  return intervals.reduce((total, interval) => total + interval.end - interval.start, 0);
}

export class DownloadTransferRegistry {
  private readonly _sessions = new Map<string, DownloadSession>();

  constructor(
    private readonly _context: DownloadContext,
    private readonly _idleMs = DOWNLOAD_RANGE_AGGREGATION_IDLE_MS,
  ) {}

  flushIdle(): void {
    for (const session of this._sessions.values()) {
      if (session.activeRequests === 0) this._finalize(session);
    }
  }

  begin(filePath: string, name: string, total: number): DownloadTransferHandle {
    const key = `${filePath.toLowerCase()}\u0000${total}`;
    let session = this._sessions.get(key);
    if (session?.cancelled || session?.failed) {
      // Retire a sessão encerrada da chave reutilizável, mas não remova seu
      // tracker enquanto ainda houver GETs antigos liquidando seus sockets.
      if (session.activeRequests === 0) this._finalize(session);
      else if (this._sessions.get(key) === session) this._sessions.delete(key);
      session = undefined;
    }
    if (!session) session = this._createSession(key, filePath, name, total);
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    if (session.activeRequests > 0 || session.tracker.done > 0) this._resetSample(session);
    session.activeRequests += 1;
    return this._createHandle(session);
  }

  private _resetSample(session: DownloadSession): void {
    const now = Date.now();
    session.tracker._sampleAt = now;
    session.tracker._sampleDone = session.tracker.done;
    session.tracker._changedAt = now;
    session.tracker.speedBps = 0;
    this._context.onActivity();
  }

  private _createSession(key: string, filePath: string, name: string, total: number): DownloadSession {
    const tracker = this._context._track('baixando', name, total, filePath);
    const session: DownloadSession = {
      key,
      tracker,
      total: Math.max(0, total),
      intervals: [],
      activeRequests: 0,
      controls: new Map(),
      nextControlId: 0,
      timer: null,
      failed: null,
      cancelled: false,
      paused: false,
      finalized: false,
    };
    this._sessions.set(key, session);
    return session;
  }

  private _createHandle(session: DownloadSession): DownloadTransferHandle {
    let finished = false;
    let controlId: number | null = null;
    return {
      tracker: session.tracker,
      report: (start, endExclusive) => this._report(session, start, endExclusive),
      attachControl: (control) => {
        if (controlId !== null || session.finalized) return;
        controlId = ++session.nextControlId;
        session.controls.set(controlId, control);
        if (session.paused) control.pause?.();
        if (session.controls.size !== 1) return;
        this._context.registerTransferControl(session.tracker.id, {
          pause: () => this._controlAll(session, 'pause'),
          resume: () => this._controlAll(session, 'resume'),
          cancel: () => this._cancelAll(session),
        });
      },
      finish: (error, cancelled = false) => {
        if (finished) return;
        finished = true;
        if (controlId !== null) session.controls.delete(controlId);
        this._finishRequest(session, error || null, cancelled);
      },
    };
  }

  private _report(session: DownloadSession, start: number, endExclusive: number): void {
    if (session.finalized || session.cancelled || session.failed) return;
    const safeStart = Math.max(0, Math.min(session.total, Math.floor(start)));
    const safeEnd = Math.max(safeStart, Math.min(session.total, Math.floor(endExclusive)));
    if (safeEnd <= safeStart) return;
    session.intervals = mergeInterval(session.intervals, { start: safeStart, end: safeEnd });
    session.tracker.set(coveredBytes(session.intervals));
  }

  private _controlAll(session: DownloadSession, method: 'pause' | 'resume'): boolean {
    if (session.finalized) return false;
    session.paused = method === 'pause';
    let succeeded = true;
    for (const control of session.controls.values()) {
      const action = control[method];
      if (typeof action === 'function' && !action()) succeeded = false;
    }
    session.tracker.paused = session.paused || session.tracker.connectivityPaused === true;
    session.tracker.manualPaused = session.paused;
    session.tracker.speedBps = 0;
    return succeeded;
  }

  private _cancelAll(session: DownloadSession): void {
    if (session.finalized) return;
    session.cancelled = true;
    for (const control of session.controls.values()) control.cancel();
    if (session.activeRequests === 0) this._finalize(session);
  }

  private _finishRequest(session: DownloadSession, error: Error | null, cancelled: boolean): void {
    if (session.finalized) return;
    session.activeRequests = Math.max(0, session.activeRequests - 1);
    if (error && !session.failed) {
      session.failed = error;
      session.tracker.error = error.message;
    }
    if (cancelled) session.cancelled = true;
    if (session.activeRequests > 0) return;
    if (session.failed || session.cancelled || session.tracker.done >= session.total) {
      this._finalize(session);
      return;
    }
    session.timer = setTimeout(() => this._finalize(session), this._idleMs);
    if (typeof session.timer.unref === 'function') session.timer.unref();
  }

  private _finalize(session: DownloadSession): void {
    if (session.finalized) return;
    session.finalized = true;
    if (session.timer) clearTimeout(session.timer);
    if (this._sessions.get(session.key) === session) this._sessions.delete(session.key);
    const finishedAt = Date.now();
    try {
      if (!session.failed && !session.cancelled && session.total > 0 && session.tracker.done >= session.total) {
        this._context.onTransferComplete({
          id: session.tracker.id,
          type: 'concluído',
          direction: 'download',
          name: session.tracker.name,
          path: session.tracker.path,
          done: session.total,
          total: session.total,
          started: session.tracker.started,
          finishedAt,
          ts: finishedAt,
        });
        try {
          this._context.requestCacheReclaim?.('download');
        } catch {
          // Cache housekeeping must never fail a completed download.
        }
      }
    } finally {
      this._context._untrack(session.tracker);
    }
  }
}

const registries = new WeakMap<object, DownloadTransferRegistry>();

export function downloadTransferRegistry(context: DriveContext): DownloadTransferRegistry {
  let registry = registries.get(context);
  if (!registry) {
    registry = new DownloadTransferRegistry(context);
    registries.set(context, registry);
  }
  return registry;
}

export function flushIdleDownloadTransfers(context: DriveContext): void {
  registries.get(context)?.flushIdle();
}
