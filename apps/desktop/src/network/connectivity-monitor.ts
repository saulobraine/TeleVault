import type { IsCancelledFn } from '../webdav/types';

export type ConnectivityState = 'unknown' | 'online' | 'unstable' | 'offline' | 'stopped';

export interface ConnectivityProbeResult {
  google: boolean;
  cloudflare: boolean;
}

export interface ConnectivitySnapshot {
  state: ConnectivityState;
  checkedAt: number | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  endpoints: ConnectivityProbeResult | null;
}

export interface ConnectivityMonitorOptions {
  probe?: () => Promise<ConnectivityProbeResult>;
  intervalMs?: number;
  requestTimeoutMs?: number;
  failureThreshold?: number;
  recoveryThreshold?: number;
  onStateChange?: (snapshot: ConnectivitySnapshot) => void;
  log?: (line: string) => void;
}

const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 4_000;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_RECOVERY_THRESHOLD = 2;
const PROBE_URLS = {
  google: 'https://www.google.com/generate_204',
  cloudflare: 'https://www.cloudflare.com/cdn-cgi/trace',
} as const;

async function probeEndpoint(url: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, { method: 'GET', signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function probePublicEndpoints(timeoutMs: number): Promise<ConnectivityProbeResult> {
  const [google, cloudflare] = await Promise.all([
    probeEndpoint(PROBE_URLS.google, timeoutMs),
    probeEndpoint(PROBE_URLS.cloudflare, timeoutMs),
  ]);
  return { google, cloudflare };
}

function abortError(): Error {
  return Object.assign(new Error('Espera de conectividade cancelada.'), { code: 'ECONNABORTED' });
}

interface StateInput {
  reachable: boolean;
  previous: ConnectivityState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  failureThreshold: number;
  recoveryThreshold: number;
  endpoints: ConnectivityProbeResult;
}

function resolveState(input: StateInput): ConnectivityState {
  if (!input.reachable) return input.consecutiveFailures >= input.failureThreshold || input.previous === 'offline' ? 'offline' : 'unstable';
  if (input.previous === 'offline' && input.consecutiveSuccesses < input.recoveryThreshold) return 'offline';
  return input.endpoints.google && input.endpoints.cloudflare ? 'online' : 'unstable';
}

export class ConnectivityMonitor {
  private readonly _probe: () => Promise<ConnectivityProbeResult>;
  private readonly _intervalMs: number;
  private readonly _failureThreshold: number;
  private readonly _recoveryThreshold: number;
  private readonly _onStateChange: (snapshot: ConnectivitySnapshot) => void;
  private readonly _log: (line: string) => void;
  private _snapshot: ConnectivitySnapshot = {
    state: 'unknown', checkedAt: null, consecutiveFailures: 0, consecutiveSuccesses: 0, endpoints: null,
  };
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _checking: Promise<void> | null = null;
  private _waiters = new Set<() => void>();
  private _stopped = false;

  constructor(options: ConnectivityMonitorOptions = {}) {
    const timeoutMs = Math.max(250, Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this._probe = options.probe ?? (() => probePublicEndpoints(timeoutMs));
    this._intervalMs = Math.max(1_000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
    this._failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD));
    this._recoveryThreshold = Math.max(1, Math.floor(options.recoveryThreshold ?? DEFAULT_RECOVERY_THRESHOLD));
    this._onStateChange = options.onStateChange ?? (() => {});
    this._log = options.log ?? (() => {});
  }

  get snapshot(): ConnectivitySnapshot {
    return { ...this._snapshot, endpoints: this._snapshot.endpoints ? { ...this._snapshot.endpoints } : null };
  }

  get isAvailable(): boolean {
    return this._snapshot.state !== 'offline' && this._snapshot.state !== 'stopped';
  }

  get pendingWaiters(): number {
    return this._waiters.size;
  }

  start(): void {
    if (this._timer) return;
    this._stopped = false;
    void this.checkNow();
    this._timer = setInterval(() => { void this.checkNow(); }, this._intervalMs);
    this._timer.unref?.();
  }

  stop(): void {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._stopped = true;
    this._snapshot = { ...this._snapshot, state: 'stopped' };
    this._wakeWaiters();
  }

  async checkNow(): Promise<void> {
    if (this._stopped) return;
    if (this._checking) return this._checking;
    this._checking = this._performCheck().finally(() => { this._checking = null; });
    return this._checking;
  }

  async waitUntilAvailable(isCancelled?: IsCancelledFn): Promise<void> {
    if (isCancelled?.()) throw abortError();
    if (this._stopped) throw Object.assign(new Error('Monitor de conectividade encerrado.'), { code: 'ENETDOWN' });
    if (this.isAvailable) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let offCancel: (() => void) | null = null;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this._waiters.delete(wake);
        offCancel?.();
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };
      const wake = (): void => {
        if (this._stopped) return finish(Object.assign(new Error('Monitor de conectividade encerrado.'), { code: 'ENETDOWN' }));
        if (this.isAvailable) finish();
      };
      this._waiters.add(wake);
      if (typeof isCancelled?.onCancel === 'function') offCancel = isCancelled.onCancel(() => finish(abortError()));
      if (isCancelled?.()) finish(abortError());
      wake();
    });
  }

  private async _performCheck(): Promise<void> {
    let endpoints: ConnectivityProbeResult;
    try {
      endpoints = await this._probe();
    } catch {
      endpoints = { google: false, cloudflare: false };
    }
    if (this._stopped) return;
    const reachable = endpoints.google || endpoints.cloudflare;
    const consecutiveFailures = reachable ? 0 : this._snapshot.consecutiveFailures + 1;
    const consecutiveSuccesses = reachable ? this._snapshot.consecutiveSuccesses + 1 : 0;
    const previous = this._snapshot.state;
    const state = resolveState({
      reachable,
      previous,
      consecutiveFailures,
      consecutiveSuccesses,
      failureThreshold: this._failureThreshold,
      recoveryThreshold: this._recoveryThreshold,
      endpoints,
    });

    this._snapshot = { state, checkedAt: Date.now(), consecutiveFailures, consecutiveSuccesses, endpoints };
    if (previous !== state) {
      this._log(`[network] state=${state} google=${endpoints.google ? 'ok' : 'fail'} cloudflare=${endpoints.cloudflare ? 'ok' : 'fail'} failures=${consecutiveFailures} successes=${consecutiveSuccesses}`);
      this._onStateChange(this.snapshot);
    }
    if (this.isAvailable) this._wakeWaiters();
  }

  private _wakeWaiters(): void {
    for (const wake of [...this._waiters]) wake();
  }
}
