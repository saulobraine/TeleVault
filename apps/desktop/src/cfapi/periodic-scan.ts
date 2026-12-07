'use strict';

import type { DiskEntry } from './discovery';
import { joinSyncRoot } from './sync-bridge';
import type { LocalEvent, LocalEventKind } from './sync-bridge';

export interface PeriodicIndexNode {
  type: string;
  size?: number;
}

export type ExclusiveScanResult<T> =
  | { acquired: false }
  | { acquired: true; value: T };

export interface PeriodicLocalScannerOptions {
  intervalMs?: number;
  syncRootPath: string;
  scan: (signal?: AbortSignal) => Promise<DiskEntry[]>;
  shutdownTimeoutMs?: number;
  getIndexNode: (indexPath: string) => PeriodicIndexNode | null;
  runExclusiveScan?: <T>(work: () => Promise<T>) => Promise<ExclusiveScanResult<T>>;
  isBusy?: () => boolean;
  dispatch: (event: LocalEvent) => Promise<boolean>;
  log?: (...args: unknown[]) => void;
  now?: () => number;
}

interface FileFingerprint {
  size: number;
  mtimeMs: number;
}

const DEFAULT_INTERVAL_MS = 5 * 60_000;

/**
 * Periodically reconciles disk metadata with the current local index. It never
 * reads file contents or calls an uploader: every candidate enters the supplied
 * normal lifecycle dispatcher as create/change. Cloud Files placeholders and
 * indeterminate sidecar probes fail closed.
 */
export class PeriodicLocalScanner {
  private readonly _opts: PeriodicLocalScannerOptions;
  private readonly _baselines = new Map<string, FileFingerprint>();
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _running: Promise<void> | null = null;
  private _abortController: AbortController | null = null;
  private _stopped = false;

  constructor(opts: PeriodicLocalScannerOptions) {
    this._opts = opts;
  }

  get isScanning(): boolean {
    return this._running !== null;
  }

  seedBaseline(entries: readonly DiskEntry[]): void {
    for (const entry of entries) {
      if (entry.type !== 'file' || entry.isPlaceholder === true || entry.placeholderKnown === false || entry.hydrated === false) continue;
      const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!relPath) continue;
      this._baselines.set(relPath, { size: entry.size, mtimeMs: entry.mtimeMs });
    }
  }

  start(): void {
    if (this._timer || this._stopped) return;
    const intervalMs = Math.max(1, Math.floor(this._opts.intervalMs ?? DEFAULT_INTERVAL_MS));
    // Deliberately interval-only: the first disk scan is not run at startup.
    this._timer = setInterval(() => { void this.runOnce(); }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  async runOnce(): Promise<void> {
    if (this._stopped || this._running || this._opts.isBusy?.()) return;
    const controller = new AbortController();
    this._abortController = controller;
    const work = this._scanAndDispatch(controller.signal);
    this._running = work.finally(() => {
      this._running = null;
      this._abortController = null;
    });
    return this._running;
  }

  async stop(): Promise<void> {
    this._stopped = true;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._abortController?.abort();
    const running = this._running;
    if (!running) return;
    const timeoutMs = Math.max(1, Math.floor(this._opts.shutdownTimeoutMs ?? 2500));
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      running.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    if (this._running) this._opts.log?.('[cfapi-periodic] scan cancellation exceeded shutdown budget; worker termination requested.');
  }

  private async _scanAndDispatch(signal: AbortSignal): Promise<void> {
    try {
      const result = this._opts.runExclusiveScan
        ? await this._opts.runExclusiveScan(() => this._opts.scan(signal))
        : { acquired: true as const, value: await this._opts.scan(signal) };
      if (!result.acquired || this._stopped || signal.aborted) return;

      const baselinesAfterScan = new Map<string, FileFingerprint>();
      const candidates: Array<{ path: string; kind: Extract<LocalEventKind, 'create' | 'change'>; fingerprint: FileFingerprint }> = [];
      for (const entry of result.value) {
        if (this._stopped) return;
        if (entry.type !== 'file' || entry.isPlaceholder === true || entry.placeholderKnown === false || entry.hydrated === false) continue;
        const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!relPath) continue;
        const indexPath = `/${relPath}`;
        const node = this._opts.getIndexNode(indexPath);
        const fingerprint = { size: entry.size, mtimeMs: entry.mtimeMs };
        const previous = this._baselines.get(relPath);
        if (!node) {
          candidates.push({ path: relPath, kind: 'create', fingerprint });
          continue;
        }
        if (node.type !== 'file') continue;
        const sizeChanged = typeof node.size === 'number' && node.size !== entry.size;
        const observedChanged = previous !== undefined
          && (previous.size !== entry.size || previous.mtimeMs !== entry.mtimeMs);
        if (sizeChanged || observedChanged) {
          candidates.push({ path: relPath, kind: 'change', fingerprint });
          continue;
        }
        // A known indexed file first encountered by this scanner is its initial
        // baseline, not evidence of a local edit.
        baselinesAfterScan.set(relPath, fingerprint);
      }

      if (this._stopped) return;
      for (const candidate of candidates) {
        if (this._stopped) return;
        // Watcher events, boot discovery, or retries may have started after the
        // scan lock was released. Leave these candidates un-baselined for the
        // next interval rather than overlap active work.
        if (this._opts.isBusy?.()) break;
        const event: LocalEvent = {
          kind: candidate.kind,
          path: this._absolutePath(candidate.path),
          at: (this._opts.now ?? Date.now)(),
        };
        try {
          if (await this._opts.dispatch(event)) baselinesAfterScan.set(candidate.path, candidate.fingerprint);
        } catch (err) {
          this._opts.log?.('[cfapi-periodic] dispatch falhou; caminho permanece elegível para retry:', candidate.path, err instanceof Error ? err.message : String(err));
        }
      }

      for (const [relPath, fingerprint] of baselinesAfterScan) {
        this._baselines.set(relPath, fingerprint);
      }
    } catch (err) {
      // An incomplete/failed snapshot must not advance any file baseline.
      this._opts.log?.('[cfapi-periodic] scan falhou; baseline preservado:', err instanceof Error ? err.message : String(err));
    }
  }

  private _absolutePath(relPath: string): string {
    return joinSyncRoot(this._opts.syncRootPath, relPath);
  }
}
