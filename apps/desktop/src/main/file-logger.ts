'use strict';
// Daily-rotating file logger for the main process.
// One file per day (`main-2026-12-04.log`), oldest deleted past the retention window.
// Every write is flushed immediately: a process that dies must still leave its last line.

import fs = require('node:fs');
import path = require('node:path');

const DEFAULT_RETENTION_DAYS = 3;

export interface FileLoggerOptions {
  /** Directory that holds `*.log` files. */
  logDir: string;
  /** Basename prefix, e.g. 'main' -> main-2026-12-04.log */
  prefix?: string;
  /** How many daily files to keep. Default 3. */
  retentionDays?: number;
  /** Injected clock so tests can cross day boundaries. */
  now?: () => Date;
}

/** `2026-12-04` in local time: a day boundary the user actually recognises. */
export function dayStamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** `18:42:07.123` — millisecond precision, because ordering matters when debugging. */
export function isoTime(date: Date): string {
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${h}:${mi}:${s}.${ms}`;
}

export class FileLogger {
  private readonly _dir: string;
  private readonly _prefix: string;
  private readonly _retentionDays: number;
  private readonly _now: () => Date;
  private _file: string;
  private _stamp: string;

  constructor(options: FileLoggerOptions) {
    this._dir = options.logDir;
    this._prefix = options.prefix ?? 'main';
    this._retentionDays = Math.max(1, options.retentionDays ?? DEFAULT_RETENTION_DAYS);
    this._now = options.now ?? (() => new Date());
    fs.mkdirSync(this._dir, { recursive: true });
    this._stamp = dayStamp(this._now());
    this._file = this._pathFor(this._stamp);
    this.prune();
  }

  get file(): string {
    return this._file;
  }

  log(line: string): void {
    const now = this._now();
    const stamp = dayStamp(now);
    // Roll over at midnight without waiting for a restart.
    if (stamp !== this._stamp) {
      this._stamp = stamp;
      this._file = this._pathFor(stamp);
      this.prune();
    }
    try {
      fs.appendFileSync(this._file, `${isoTime(now)} ${line}\n`);
    } catch {
      // Never let logging break the app.
    }
  }

  /** Kept for callers that used to batch; writes are immediate now. */
  flush(): void {}

  /** Deletes daily files older than the retention window. */
  prune(): void {
    try {
      // Day-granular cutoff: exactly `retentionDays` daily files survive (today
      // plus the previous retentionDays-1), independent of the hour. A
      // now-minus-N-days cutoff kept an extra file just after midnight and
      // dropped one at noon for the same window.
      const now = this._now();
      const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const cutoff = todayMidnight - (this._retentionDays - 1) * 86_400_000;
      for (const name of fs.readdirSync(this._dir)) {
        this._pruneOne(name, cutoff);
      }
    } catch {
      // Pruning is best-effort.
    }
  }

  private _pruneOne(name: string, cutoff: number): void {
    try {
      if (!name.endsWith('.log')) return;
      if (name.startsWith(`${this._prefix}-`)) {
        const stamp = name.slice(this._prefix.length + 1, -4);
        const when = Date.parse(`${stamp}T00:00:00`);
        if (Number.isNaN(when) || when >= cutoff) return;
        fs.rmSync(path.join(this._dir, name), { force: true });
        return;
      }
      if (!this._isStaleArchivedDiagnostic(name, cutoff)) return;
      fs.rmSync(path.join(this._dir, name), { force: true });
    } catch {
      // One locked entry must not strand the remaining retention deletes.
    }
  }

  private _isStaleArchivedDiagnostic(name: string, cutoff: number): boolean {
    if (!isArchivedDiagnosticName(name)) return false;
    try {
      return fs.statSync(path.join(this._dir, name)).mtimeMs < cutoff;
    } catch {
      return false;
    }
  }

  private _pathFor(stamp: string): string {
    return path.join(this._dir, `${this._prefix}-${stamp}.log`);
  }
}

function isArchivedDiagnosticName(name: string): boolean {
  return name.startsWith('startup-lock-') || name.startsWith('startup-diagnostics-') || name.startsWith('televault-startup-diagnostics-');
}
