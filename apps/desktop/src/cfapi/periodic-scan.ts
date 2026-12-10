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

export type PeriodicScanStatus = 'completed' | 'busy' | 'stopped' | 'failed';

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
/** Teto do 1o dreno pos-mount: discovery lento/preso nao adia sem limite. */
export const FIRST_DRAIN_TIMEOUT_MS = 60_000;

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
  private _running: Promise<PeriodicScanStatus> | null = null;
  private _firstDrainTimer: ReturnType<typeof setTimeout> | null = null;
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
      // An ordinary file absent from Cloud Files reports isPlaceholder=false and
      // hydrated=false; that is a local candidate, not an offline placeholder.
      // Only confirmed placeholders or an unknown probe fail closed.
      if (entry.type !== 'file' || entry.isPlaceholder === true || entry.placeholderKnown !== true) continue;
      const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!relPath) continue;
      this._baselines.set(relPath, { size: entry.size, mtimeMs: entry.mtimeMs });
    }
    if (this._firstDrainTimer) { clearTimeout(this._firstDrainTimer); this._firstDrainTimer = null; }
    // E1 (decisao Maestro/usuario): o seed do boot discovery e o gatilho do
    // primeiro dreno — pendentes pre-boot entram na fila ja, sem esperar o
    // tick do intervalo nem depender de botao manual. Apos semear: intacto
    // nao redispara; novo/modificado descobre e despacha neste runOnce.
    void this.runOnce().catch(() => { /* tick do intervalo retenta */ });
  }

  start(firstDrainTimeoutMs: number = FIRST_DRAIN_TIMEOUT_MS): void {
    if (this._timer || this._stopped) return;
    const intervalMs = Math.max(1, Math.floor(this._opts.intervalMs ?? DEFAULT_INTERVAL_MS));
    // Interval ticks cover steady-state; the boot drain is seeded via
    // seedBaseline, which fires the first runOnce immediately (E1). Se o
    // discovery travar antes do seed, este timer dispara o 1o dreno em
    // <= firstDrainTimeoutMs apos o mount (teto nomeado, sem busy infinito).
    this._timer = setInterval(() => { void this.runOnce(); }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    const budget = Math.max(1, Math.floor(firstDrainTimeoutMs));
    this._firstDrainTimer = setTimeout(() => {
      this._firstDrainTimer = null;
      this._opts.log?.('[cfapi-periodic] primeiro dreno por timeout (discovery nao semeou a tempo); tentando runOnce nomeado.');
      void this.runOnce().catch(() => { /* tick do intervalo retenta */ });
    }, budget);
    if (typeof this._firstDrainTimer.unref === 'function') this._firstDrainTimer.unref();
  }

  async runOnce(): Promise<PeriodicScanStatus> {
    if (this._stopped) return 'stopped';
    // O seed dispara o primeiro dreno de forma fire-and-forget; uma chamada
    // explícita logo em seguida (boot/teste) deve aguardar esse mesmo scan,
    // não devolver 'busy' espúrio ao caller que só quer o resultado dele.
    if (this._running) {
      const result = await this._running;
      return this._stopped ? 'stopped' : result;
    }
    if (this._opts.isBusy?.()) return 'busy';
    const controller = new AbortController();
    this._abortController = controller;
    const work = this._scanAndDispatch(controller.signal);
    this._running = work.finally(() => {
      this._running = null;
      this._abortController = null;
    });
    const result = await this._running;
    return this._stopped ? 'stopped' : result;
  }

  async stop(): Promise<void> {
    this._stopped = true;
    if (this._firstDrainTimer) { clearTimeout(this._firstDrainTimer); this._firstDrainTimer = null; }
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

  private async _scanAndDispatch(signal: AbortSignal): Promise<PeriodicScanStatus> {
    try {
      const result = this._opts.runExclusiveScan
        ? await this._opts.runExclusiveScan(() => this._opts.scan(signal))
        : { acquired: true as const, value: await this._opts.scan(signal) };
      if (!result.acquired) return 'busy';
      if (this._stopped || signal.aborted) return 'stopped';

      const baselinesAfterScan = new Map<string, FileFingerprint>();
      const candidates: Array<{ path: string; kind: Extract<LocalEventKind, 'create' | 'change'>; fingerprint: FileFingerprint; isPlaceholder: false }> = [];
      for (const entry of result.value) {
        if (this._stopped || signal.aborted) return 'stopped';
        // An ordinary file absent from Cloud Files reports isPlaceholder=false and
      // hydrated=false; that is a local candidate, not an offline placeholder.
      // Only confirmed placeholders or an unknown probe fail closed.
      if (entry.type !== 'file' || entry.isPlaceholder === true || entry.placeholderKnown !== true) continue;
        const relPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!relPath) continue;
        const indexPath = `/${relPath}`;
        const node = this._opts.getIndexNode(indexPath);
        const fingerprint = { size: entry.size, mtimeMs: entry.mtimeMs };
        const previous = this._baselines.get(relPath);
        if (!node) {
          candidates.push({ path: relPath, kind: 'create', fingerprint, isPlaceholder: false });
          continue;
        }
        if (node.type !== 'file') continue;
        const sizeChanged = typeof node.size === 'number' && node.size !== entry.size;
        const observedChanged = previous !== undefined
          && (previous.size !== entry.size || previous.mtimeMs !== entry.mtimeMs);
        if (sizeChanged || observedChanged) {
          candidates.push({ path: relPath, kind: 'change', fingerprint, isPlaceholder: false });
          continue;
        }
        // A known indexed file first encountered by this scanner is its initial
        // baseline, not evidence of a local edit.
        baselinesAfterScan.set(relPath, fingerprint);
      }

      if (this._stopped || signal.aborted) return 'stopped';
      let resultStatus: PeriodicScanStatus = 'completed';
      for (const candidate of candidates) {
        if (this._stopped || signal.aborted) return 'stopped';
        // Watcher events, boot discovery, or retries may have started after the
        // scan lock was released. Do not report success for skipped candidates.
        if (this._opts.isBusy?.()) { resultStatus = 'busy'; break; }
        const event: LocalEvent = {
          kind: candidate.kind,
          path: this._absolutePath(candidate.path),
          at: (this._opts.now ?? Date.now)(),
          isPlaceholder: candidate.isPlaceholder,
        };
        try {
          if (await this._opts.dispatch(event)) baselinesAfterScan.set(candidate.path, candidate.fingerprint);
          else resultStatus = 'failed';
        } catch (err) {
          resultStatus = 'failed';
          this._opts.log?.('[cfapi-periodic] dispatch falhou; caminho permanece elegível para retry:', candidate.path, err instanceof Error ? err.message : String(err));
        }
      }

      if (this._stopped || signal.aborted) return 'stopped';
      for (const [relPath, fingerprint] of baselinesAfterScan) {
        this._baselines.set(relPath, fingerprint);
      }
      return resultStatus;
    } catch (err) {
      // An incomplete/failed snapshot must not advance any file baseline.
      this._opts.log?.('[cfapi-periodic] scan falhou; baseline preservado:', err instanceof Error ? err.message : String(err));
      return signal.aborted || this._stopped ? 'stopped' : 'failed';
    }
  }

  private _absolutePath(relPath: string): string {
    return joinSyncRoot(this._opts.syncRootPath, relPath);
  }
}
