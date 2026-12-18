'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Startup diagnostics use a monotonic clock; elapsed time is independent of wall-clock adjustments. */
export type StartupLog = (line: string) => void;

/** Bounded, best-effort fallback for the short period before the file logger exists. */
export function createBoundedStartupFallback(filePath: string, maxBytes = 16 * 1024): {
  log: StartupLog;
  flush: () => Promise<void>;
  flushSync: () => void;
  clear: () => void;
  archiveAndClear: (destinationPath: string) => boolean;
} {
  const limit = Math.max(1024, Math.floor(maxBytes));
  let pendingLines: string[] = [];
  let drainPromise: Promise<void> | null = null;
  let generation = 0;

  const formatLine = (line: string): string => {
    const flatLine = line.replace(/[\r\n]/g, ' ').replaceAll('[...truncated...]', '[..truncated..]');
    return `${flatLine.length > 512 ? `${flatLine.slice(0, 340)} [...truncated...] ${flatLine.slice(-127)}` : flatLine}\n`;
  };

  const writeLineSync = (safeLine: string): void => {
    try {
      try {
        if (fs.statSync(filePath).size + Buffer.byteLength(safeLine, 'utf8') > limit) {
          fs.writeFileSync(filePath, '', { mode: 0o600 });
        }
      } catch {
        // File may not exist yet.
      }
      fs.appendFileSync(filePath, safeLine, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Fallback diagnostics must never affect startup.
    }
  };

  const drainAsync = async (): Promise<void> => {
    while (pendingLines.length > 0) {
      const gen = generation;
      const safeLine = pendingLines[0];
      try {
        try {
          const st = await fs.promises.stat(filePath);
          if (gen !== generation) return;
          if (st.size + Buffer.byteLength(safeLine, 'utf8') > limit) {
            await fs.promises.writeFile(filePath, '', { mode: 0o600 });
          }
        } catch {
          // File may not exist yet.
        }
        if (gen !== generation) return;
        await fs.promises.appendFile(filePath, safeLine, { encoding: 'utf8', mode: 0o600 });
        if (gen !== generation) return;
        pendingLines.shift();
      } catch {
        if (gen !== generation) return;
        pendingLines.shift();
        // Fallback diagnostics must never affect startup.
      }
    }
  };

  const scheduleDrain = (): void => {
    if (drainPromise) return;
    drainPromise = drainAsync().finally(() => {
      drainPromise = null;
      if (pendingLines.length > 0) scheduleDrain();
    });
  };

  const flushSync = (): void => {
    generation += 1;
    const batch = pendingLines.splice(0);
    for (const safeLine of batch) {
      writeLineSync(safeLine);
    }
  };

  return {
    log: (line) => {
      try {
        pendingLines.push(formatLine(line));
        scheduleDrain();
      } catch {
        // Fallback diagnostics must never affect startup.
      }
    },
    flush: async () => {
      if (drainPromise) await drainPromise;
      while (pendingLines.length > 0) {
        scheduleDrain();
        if (drainPromise) await drainPromise;
      }
    },
    flushSync,
    clear: () => {
      // O pid é a identidade do arquivo: sob pid reciclado, o clear do boot seguinte bem-sucedido apaga o diagnóstico do boot anterior — resíduo aceito (teste 'fallback de boot com pid reciclado soma ao diagnostico anterior e o clear do novo boot o remove' em startup-timing.test.js).
      generation += 1;
      pendingLines = [];
      try { fs.rmSync(filePath, { force: true }); } catch { /* best-effort cleanup */ }
    },
    archiveAndClear: (destinationPath) => {
      try {
        flushSync();
        const diagnostics = fs.readFileSync(filePath);
        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        let candidate = destinationPath;
        for (let attempt = 1; attempt <= 100; attempt += 1) {
          try {
            fs.writeFileSync(candidate, diagnostics, { flag: 'wx', mode: 0o600 });
            generation += 1;
            pendingLines = [];
            fs.rmSync(filePath, { force: true });
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
            candidate = destinationPath.replace(/\.log$/, `-${attempt + 1}.log`);
            if (candidate === destinationPath) candidate = `${destinationPath}-${attempt + 1}`;
          }
        }
        return false;
      } catch {
        // Preserve the fallback when it could not be archived safely.
        return false;
      }
    },
  };
}

export function monotonicNowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function safeErrorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error && typeof error.name === 'string') {
    return error.name.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48) || 'Error';
  }
  return 'Error';
}

export function logStartupEvent(
  log: StartupLog,
  stage: string,
  event: 'start' | 'end' | 'error' | 'timeout',
  startedAt: number,
  fields: string = '',
): void {
  const elapsedMs = Math.max(0, monotonicNowMs() - startedAt);
  try {
    log(`[startup] stage=${stage} event=${event} elapsedMs=${elapsedMs.toFixed(1)}${fields ? ` ${fields}` : ''}`);
  } catch {
    // Diagnostics must never affect startup behavior.
  }
}

export function measureStartupSync<T>(stage: string, log: StartupLog, work: () => T): T {
  const startedAt = monotonicNowMs();
  logStartupEvent(log, stage, 'start', startedAt);
  try {
    const result = work();
    logStartupEvent(log, stage, 'end', startedAt);
    return result;
  } catch (error) {
    logStartupEvent(log, stage, 'error', startedAt, `errorName=${safeErrorName(error)}`);
    throw error;
  }
}

/** Observe an event signal with an unref'ed timeout; it never gates the caller. */
export function observeStartupSignal(
  stage: string,
  log: StartupLog,
  subscribe: (complete: () => void) => void | (() => void),
  timeoutMs: number,
): void {
  const startedAt = monotonicNowMs();
  logStartupEvent(log, stage, 'start', startedAt);
  let settled = false;
  let unsubscribe: (() => void) | undefined;
  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    unsubscribe?.();
    logStartupEvent(log, stage, 'timeout', startedAt, `timeoutMs=${timeoutMs}`);
  }, timeoutMs);
  timeout.unref?.();
  const cleanup = subscribe(() => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    unsubscribe?.();
    logStartupEvent(log, stage, 'end', startedAt);
  });
  unsubscribe = typeof cleanup === 'function' ? cleanup : undefined;
}

/**
 * Observe a readiness signal whose late delivery still matters after its diagnostic timeout.
 * Unlike observeStartupSignal, timeout only logs; the listener remains armed until done() or dispose().
 */
export function observePersistentStartupSignal(
  stage: string,
  log: StartupLog,
  subscribe: (complete: () => void) => void | (() => void),
  timeoutMs: number,
): () => void {
  const startedAt = monotonicNowMs();
  logStartupEvent(log, stage, 'start', startedAt);
  let completed = false;
  let disposed = false;
  let timedOut = false;
  let unsubscribe: (() => void) | undefined;
  const timeout = setTimeout(() => {
    if (completed || disposed) return;
    timedOut = true;
    logStartupEvent(log, stage, 'timeout', startedAt, `timeoutMs=${timeoutMs}`);
  }, Math.max(1, timeoutMs));
  timeout.unref?.();
  const complete = (): void => {
    if (completed || disposed) return;
    completed = true;
    clearTimeout(timeout);
    unsubscribe?.();
    logStartupEvent(log, stage, 'end', startedAt, timedOut ? 'late=true' : '');
  };
  try {
    const cleanup = subscribe(complete);
    unsubscribe = typeof cleanup === 'function' ? cleanup : undefined;
    if (completed) unsubscribe?.();
  } catch {
    // Readiness observation must not break window startup; caller may still dispose it.
  }
  return (): void => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timeout);
    if (!completed) unsubscribe?.();
  };
}

/** Observe an existing promise without awaiting it, replacing it, or changing its rejection. */
export function observeStartupPromise<T>(
  stage: string,
  log: StartupLog,
  promise: Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const startedAt = monotonicNowMs();
  logStartupEvent(log, stage, 'start', startedAt);
  let settled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timeout = setTimeout(() => {
      if (settled) return;
      logStartupEvent(log, stage, 'timeout', startedAt, `timeoutMs=${timeoutMs}`);
    }, timeoutMs);
    timeout.unref?.();
  }
  promise.then(
    () => {
      settled = true;
      if (timeout) clearTimeout(timeout);
      logStartupEvent(log, stage, 'end', startedAt);
    },
    (error: unknown) => {
      settled = true;
      if (timeout) clearTimeout(timeout);
      logStartupEvent(log, stage, 'error', startedAt, `errorName=${safeErrorName(error)}`);
    },
  );
  return promise;
}
