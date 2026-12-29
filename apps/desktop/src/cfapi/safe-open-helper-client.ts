'use strict';
// Client for the native no-reparse safe-open helper (`--stdio-v1`).
//
// Protocol (v1):
//   - spawn once per file: `<helper> --stdio-v1` (fixed argv, no paths in argv).
//   - stdin: one line `{"root":"<canonical>","relPath":"<posix-rel>"}\n`.
//   - stdout: a single JSON header line `{"v":1,"size":<n>,"id":"<token>"} (id is a decorative producer token, pid-size; nothing verifies it, and this parser reads only v/size)\n`, then
//     EXACTLY `size` raw bytes (the file body). The helper holds a handle opened
//     beneath `root` with no-reparse semantics; sharing allows write (watched by VERIFY revalidation) but always denies delete.
//   - after the parent consumes exactly `size` bytes it writes `VERIFY\n`; the helper
//     checks the same still-open handle and writes a verification line to STDERR:
//     `TELEVAULT-VERIFY ok` or `TELEVAULT-VERIFY fail:<sanitized-reason>`.
//   - Only after `ok` does the returned Readable emit EOF; any error ⇒ the stream emits
//     'error', so the WebDAV PUT aborts before IndexStore commit.
//   - Errors are sanitized to stderr + nonzero exit; the helper never logs to stdout.
//
// Absent/unavailable helper ⇒ typed fail-closed; we never fall back to a path-based read.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import {
  registerChildProcess,
  unregisterChildProcess,
  type RegisteredChildProcess,
} from '../main/child-process-registry';

/** The minimal child surface this client uses (injectable for tests). */
export interface HelperChildLike extends RegisteredChildProcess {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(): boolean;
  on(event: 'error', listener: () => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
}

export interface SafeOpenHelperConfig {
  /** Absolute path to the built helper binary. */
  readonly helperPath: string;
  /** Canonical SyncRoot path sent over stdin (never argv). */
  readonly canonicalRoot: string;
  readonly timeoutMs?: number;
  readonly log?: (...args: unknown[]) => void;
  /** Injected spawn for tests; defaults to child_process.spawn. */
  readonly spawnImpl?: (cmd: string, args: string[]) => HelperChildLike;
  /** Injected existence check for tests; defaults to fs.existsSync. */
  readonly existsSync?: (target: string) => boolean;
}

export interface SafeOpenedFile {
  readonly stream: Readable;
  readonly size: number;
}

export class SafeOpenHelperUnavailableError extends Error {
  readonly code = 'headless-safe-open-capability-unavailable';
  constructor(reason: string) { super(`safe-open helper unavailable: ${reason}`); this.name = 'SafeOpenHelperUnavailableError'; }
}

const HEADER_MAX = 4096;
const STDERR_MAX = 8192;
const VERIFY_TAG = 'TELEVAULT-VERIFY';
/** Producer FailCode tokens; anything else on stderr collapses to a generic reason. */
const KNOWN_VERIFY_REASONS = new Set([
  'invalid-request', 'absolute-path', 'root-escape', 'reparse-denied', 'not-regular-file',
  'open-failed', 'io-failed', 'verify-mismatch', 'bad-verify',
]);

/** Resolves `absPath` to a canonical SyncRoot-relative POSIX path, or throws. */
export function toRootRelative(canonicalRoot: string, absPath: string): string {
  const rel = path.relative(path.resolve(canonicalRoot), path.resolve(absPath));
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
    throw new SafeOpenHelperUnavailableError('path-outside-root');
  }
  return rel.split(path.sep).join('/');
}

/**
 * Opens one file through the helper. Resolves once the framed header is parsed; the
 * body streams from stdout with backpressure. `VERIFY` is sent automatically after
 * `size` bytes are consumed, and the Readable withholds EOF until `ok` arrives.
 */
export function openSafeFileViaHelper(cfg: SafeOpenHelperConfig, absPath: string): Promise<SafeOpenedFile> {
  const log = cfg.log ?? (() => {});
  const relPath = toRootRelative(cfg.canonicalRoot, absPath);
  const timeoutMs = Math.max(1, cfg.timeoutMs ?? 120_000);
  const spawnImpl = cfg.spawnImpl ?? ((cmd, args) => spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true,
  }) as unknown as HelperChildLike);
  const existsSync = cfg.existsSync ?? fs.existsSync;

  return new Promise<SafeOpenedFile>((resolve, reject) => {
    // Absent binary ⇒ fail closed before spawning anything.
    if (!existsSync(cfg.helperPath)) { reject(new SafeOpenHelperUnavailableError('helper-missing')); return; }

    let child: HelperChildLike;
    try {
      child = spawnImpl(cfg.helperPath, ['--stdio-v1']);
    } catch {
      reject(new SafeOpenHelperUnavailableError('spawn-failed'));
      return;
    }
    if (!child.stdout || !child.stdin || !child.stderr) {
      try { child.kill(); } catch { /* already gone */ }
      reject(new SafeOpenHelperUnavailableError('stdio-unavailable'));
      return;
    }
    registerChildProcess(child);

    let headerBuf = Buffer.alloc(0);
    let remaining = 0;
    let verifySent = false;
    let verified = false;
    let resolved = false;
    let stderrBuf = '';
    let timer: NodeJS.Timeout | undefined;
    const body = new Readable({ read() { child.stdout?.resume?.(); } });
    // Permanent error recorder from creation: destroying this stream before any
    // consumer attaches must never crash the host with an unhandled 'error'.
    // Consumers still receive the error through their own listeners; the typed
    // promise rejection in fail() remains the pre-header propagation path.
    let streamError: Error | null = null;
    body.on('error', (error: Error) => { if (!streamError) streamError = error; });
    body.once('close', () => { try { child.kill(); } catch { /* already gone */ } });
    let failed = false;
    const fail = (reason: string): void => {
      // Idempotent: the first failure wins (typed rejection or stream destroy);
      // later failures (exit/EOF after a verify rejection) are no-ops.
      if (failed || streamError) return;
      failed = true;
      if (timer) clearTimeout(timer);
      const err = Object.assign(new Error(`safe-open failed: ${reason}`), { code: 'EVERIFYFAILED' });
      try { child.kill(); } catch { /* already gone */ }
      if (!resolved) { resolved = true; reject(new SafeOpenHelperUnavailableError(reason)); return; }
      body.destroy(err);
    };
    // Idle timer rearmed on every chunk until VERIFY: a steady drip must not die
    // on total duration, but a silent stall must fail instead of hanging forever.
    const armIdleTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fail('timeout'), timeoutMs);
    };
    armIdleTimer();

    const onStdoutError = (_e: Error): void => fail('stdout-error');
    child.stdin.on('error', () => fail('stdin-error'));
    child.stderr.on('error', () => fail('stderr-error'));
    child.stdout.on?.('error', onStdoutError);

    child.stderr.on('data', (chunk: Buffer) => {
      if (!verified) armIdleTimer();
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > STDERR_MAX) { fail('stderr-too-large'); return; }
      let nl = stderrBuf.indexOf('\n');
      while (nl >= 0) {
        const line = stderrBuf.slice(0, nl).trim();
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.startsWith(VERIFY_TAG)) {
          const result = line.slice(VERIFY_TAG.length).trim();
          if (result === 'ok' && !verified) { verified = true; if (timer) clearTimeout(timer); body.push(null); }
          else if (!verified) {
            const rawReason = result.replace(/^fail:?/, '');
            const mappedReason = KNOWN_VERIFY_REASONS.has(rawReason) ? rawReason : 'mismatch';
            fail(`verify-${mappedReason}`);
          }
        }
        nl = stderrBuf.indexOf('\n');
      }
    });

    const maybeVerify = (): void => {
      if (verifySent || remaining > 0) return;
      verifySent = true;
      try { child.stdin!.write('VERIFY\n'); } catch { fail('verify-write-failed'); }
    };
    const consume = (data: Buffer): void => {
      if (remaining <= 0) return;
      const take = data.length <= remaining ? data : data.subarray(0, remaining);
      remaining -= take.length;
      const more = body.push(take);
      if (!more) child.stdout?.pause?.();
      maybeVerify();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (!verified) armIdleTimer();
      if (remaining === 0 && !resolved) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const nl = headerBuf.indexOf(0x0a);
        if (nl < 0) {
          if (headerBuf.length > HEADER_MAX) fail('header-too-large');
          return;
        }
        const line = headerBuf.subarray(0, nl).toString('utf8');
        const rest = headerBuf.subarray(nl + 1);
        let parsed: { v?: number; size?: number };
        try { parsed = JSON.parse(line); } catch { fail('bad-header'); return; }
        if (parsed.v !== 1 || !Number.isSafeInteger(parsed.size) || (parsed.size as number) < 0) { fail('bad-header'); return; }
        remaining = parsed.size as number;
        resolved = true;
        armIdleTimer();
        resolve({ stream: body, size: remaining });
        if (rest.length) consume(rest);
        maybeVerify();
        return;
      }
      consume(chunk);
    });

    child.stdout.on('end', () => { if (!verified) fail('eof-before-verify'); });
    child.on('error', () => {
      unregisterChildProcess(child);
      fail('helper-error');
    });
    child.on('exit', (code) => {
      unregisterChildProcess(child);
      clearTimeout(timer);
      if (!verified) fail(code !== null && code !== 0 ? `exit-${code}` : 'exit-before-verify');
    });

    try {
      child.stdin.write(`${JSON.stringify({ root: cfg.canonicalRoot, relPath })}\n`);
    } catch {
      fail('stdin-write-failed');
    }
    log('safe-open helper started');
  });
}
