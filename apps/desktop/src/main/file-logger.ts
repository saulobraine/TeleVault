'use strict';
// Daily-rotating file logger for the main process.
// One file per day (`main-2026-12-04.log`), oldest deleted past the retention window.
// Writes are buffered (named flush by size, time and explicit flush()):
// log() never blocks the caller on a syscall, unlike the old appendFileSync
// per line that stalled the main thread under upload bursts. A crash may
// lose at most the last buffered chunk; a clean exit always flushes.

import fs = require('node:fs');
import path = require('node:path');

// 15 daily files = today plus the 14 previous days. One file per day, so a
// fortnight of history survives a weekend of unattended runs.
const DEFAULT_RETENTION_DAYS = 15;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_DIAGNOSTIC_FILES = 10;

export interface FileLoggerOptions {
  /** Directory that holds `*.log` files. */
  logDir: string;
  /** Basename prefix, e.g. 'main' -> main-2026-12-04.log */
  prefix?: string;
  /** How many daily files to keep. Default 15. */
  retentionDays?: number;
  /** Max size per log file before rotating to sequential suffix (`.1.log`, `.2.log`). Default 20 MiB. */
  maxFileBytes?: number;
  /** Max number of archived startup-lock/startup-diagnostics files to retain. Default 10. */
  maxDiagnosticFiles?: number;
  /** Injected clock so tests can cross day boundaries. */
  now?: () => Date;
  /** Flush when the buffered bytes reach this size. Default 64 KiB. */
  flushBytes?: number;
  /** Timed flush interval (ms). Default 250. */
  flushIntervalMs?: number;
  /** Injected append (completion via onDone) so tests need no disk. Default fs.appendFile serialized. */
  append?: (file: string, data: string, onDone: () => void) => void;
  /** Injected timer setup so tests control time. Default setTimeout. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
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

const DEFAULT_FLUSH_BYTES = 64 * 1024;
const DEFAULT_FLUSH_INTERVAL_MS = 250;

export class FileLogger {
  private readonly _dir: string;
  private readonly _prefix: string;
  private readonly _retentionDays: number;
  private readonly _maxFileBytes: number;
  private readonly _maxDiagnosticFiles: number;
  private readonly _now: () => Date;
  private readonly _flushBytes: number;
  private readonly _flushIntervalMs: number;
  private readonly _append: (file: string, data: string, onDone: () => void) => void;
  private readonly _appendSync: ((file: string, data: string) => void) | null;
  private readonly _setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly _clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private _file: string;
  private _stamp: string;
  private _partIndex = 0;
  private _currentBytes = 0;
  private _buffer = '';
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _pending: string[] = [];

  constructor(options: FileLoggerOptions) {
    this._dir = options.logDir;
    this._prefix = options.prefix ?? 'main';
    this._retentionDays = Math.max(1, options.retentionDays ?? DEFAULT_RETENTION_DAYS);
    this._maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this._maxDiagnosticFiles = Math.max(1, Math.floor(options.maxDiagnosticFiles ?? DEFAULT_MAX_DIAGNOSTIC_FILES));
    this._now = options.now ?? (() => new Date());
    this._flushBytes = Math.max(1, options.flushBytes ?? DEFAULT_FLUSH_BYTES);
    this._flushIntervalMs = Math.max(1, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this._append = options.append ?? ((file, data, onDone) => { fs.appendFile(file, data, () => onDone()); });
    // Sync exit-drain only exists for the real (non-injected) append, so
    // before-quit can guarantee a clean shutdown without slow-path cost.
    this._appendSync = options.append ? null : ((file, data) => { fs.appendFileSync(file, data); });
    this._setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    fs.mkdirSync(this._dir, { recursive: true });
    this._stamp = dayStamp(this._now());
    const initial = this._resolveInitialFile(this._stamp);
    this._partIndex = initial.partIndex;
    this._file = initial.file;
    this._currentBytes = initial.size;
    this.prune();
  }

  get file(): string {
    return this._file;
  }

  log(line: string): void {
    const now = this._now();
    const stamp = dayStamp(now);
    // Roll over at midnight without waiting for a restart. Pending bytes
    // belong to the old day file: drain them before switching.
    if (stamp !== this._stamp) {
      this._drainNow();
      this._stamp = stamp;
      this._partIndex = 0;
      this._currentBytes = 0;
      this._file = this._pathFor(stamp, 0);
      this.prune();
    }
    const entry = `${isoTime(now)} ${line}\n`;
    const entryBytes = Buffer.byteLength(entry, 'utf8');
    if (this._currentBytes > 0 && this._currentBytes + entryBytes > this._maxFileBytes) {
      this._rotateForSize();
    }
    this._buffer += entry;
    this._currentBytes += entryBytes;
    if (this._buffer.length >= this._flushBytes) this._drainNow();
    else this._armTimer();
  }

  /**
   * Exit-flush (before-quit / crash diagnostics): synchronous drain of
   * buffer + queued chunks so a clean shutdown loses nothing. The hot
   * log() path never pays this; it only runs on termination events.
   */
  flush(): void {
    if (this._timer !== null) {
      this._clearTimer(this._timer);
      this._timer = null;
    }
    if (this._appendSync) {
      const chunks = this._pending.splice(0);
      if (this._buffer) chunks.push(this._buffer);
      this._buffer = '';
      if (!chunks.length) return;
      try {
        this._appendSync(this._file, chunks.join(''));
      } catch {
        // Never let logging break the app.
      }
      return;
    }
    this._drainNow();
  }

  private _armTimer(): void {
    if (this._timer !== null || this._pending.length > 0) return;
    this._timer = this._setTimer(() => {
      this._timer = null;
      this._drainNow();
    }, this._flushIntervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  private _drainNow(): void {
    if (this._pending.length > 0) return; // serialized: one append in flight
    if (this._timer !== null) {
      this._clearTimer(this._timer);
      this._timer = null;
    }
    if (!this._buffer) return;
    const data = this._buffer;
    this._buffer = '';
    this._pending.push(data);
    try {
      this._append(this._file, data, () => {
        this._pending.shift();
        if (this._buffer) this._drainNow();
        else if (this._pending.length === 0) this._armTimer();
      });
    } catch {
      // Never let logging break the app.
      this._pending.pop();
    }
  }

  private _rotateForSize(): void {
    // Flush current buffer to the full file before advancing the sequence suffix
    // so rotated parts stay ordered and never mix lines across files.
    this.flush();
    this._partIndex += 1;
    this._currentBytes = 0;
    this._file = this._pathFor(this._stamp, this._partIndex);
  }

  private _resolveInitialFile(stamp: string): { file: string; partIndex: number; size: number } {
    for (let partIndex = 0; partIndex < 1000; partIndex += 1) {
      const candidate = this._pathFor(stamp, partIndex);
      try {
        const size = fs.statSync(candidate).size;
        if (size < this._maxFileBytes) return { file: candidate, partIndex, size };
      } catch {
        return { file: candidate, partIndex, size: 0 };
      }
    }
    return { file: this._pathFor(stamp, 1000), partIndex: 1000, size: 0 };
  }

  /** Deletes daily files older than the retention window and caps archived diagnostics count. */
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
      this._pruneDiagnosticCount();
    } catch {
      // Pruning is best-effort.
    }
  }

  private _pruneOne(name: string, cutoff: number): void {
    try {
      if (!name.endsWith('.log')) return;
      if (name.startsWith(`${this._prefix}-`)) {
        const stamp = name.slice(this._prefix.length + 1, -4).replace(/\.\d+$/, '');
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

  private _pruneDiagnosticCount(): void {
    const entries: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(this._dir)) {
      // Keep televault-startup-diagnostics-* governed by retentionDays only so
      // startup sweep tests/contracts up to -100 suffixes are never truncated.
      if (!name.endsWith('.log') || !isCountCappedDiagnosticName(name)) continue;
      try {
        entries.push({ name, mtimeMs: fs.statSync(path.join(this._dir, name)).mtimeMs });
      } catch {
        // Ignore unreadable entries.
      }
    }
    if (entries.length <= this._maxDiagnosticFiles) return;
    entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const stale of entries.slice(this._maxDiagnosticFiles)) {
      try {
        fs.rmSync(path.join(this._dir, stale.name), { force: true });
      } catch {
        // One locked entry must not strand the remaining count deletes.
      }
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

  private _pathFor(stamp: string, partIndex = 0): string {
    const suffix = partIndex > 0 ? `.${partIndex}` : '';
    return path.join(this._dir, `${this._prefix}-${stamp}${suffix}.log`);
  }
}

function isArchivedDiagnosticName(name: string): boolean {
  return name.startsWith('startup-lock-') || name.startsWith('startup-diagnostics-') || name.startsWith('televault-startup-diagnostics-');
}

function isCountCappedDiagnosticName(name: string): boolean {
  return name.startsWith('startup-lock-') || name.startsWith('startup-diagnostics-');
}
