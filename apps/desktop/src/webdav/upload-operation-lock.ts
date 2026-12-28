import crypto = require('node:crypto');
import childProcess = require('node:child_process');
import fs = require('node:fs');
import path = require('node:path');

const activeLocks = new Set<string>();
const staleAfterMs = 1000;
const retryEveryMs = 25;
const acquisitionTimeoutMs = 5000;
const maxRecoveryAttempts = 8;
const retryBackoffFactor = 2;

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, durationMs); });
}

/** Progressive backoff for consecutive recovery failures (attempt 1 => base). */
function recoveryDelay(baseMs: number, attempts: number): number {
  if (attempts <= 0) return baseMs;
  const scaled = baseMs * Math.pow(retryBackoffFactor, attempts - 1);
  return Math.max(baseMs, Math.floor(scaled));
}

/** Only a permanent failure consumes the backoff/attempt cap; busy is transient. */
function isPermanentRecoveryFailure(error: { code?: string }): boolean {
  return error.code !== 'EUPLOADINPROGRESS';
}

/** Keeps the last real (permanent) failure; a generic busy must not erase it. */
function recordReclaimFailure(
  previous: (NodeJS.ErrnoException & { code?: string }) | null,
  current: NodeJS.ErrnoException & { code?: string },
): (NodeJS.ErrnoException & { code?: string }) | null {
  if (isPermanentRecoveryFailure(current)) return current;
  if (previous === null) return current;
  return previous;
}

function inProgress(reqPath: string): Error {
  return Object.assign(new Error(`Já existe uma publicação ativa para ${reqPath}.`), { code: 'EUPLOADINPROGRESS' });
}

function unavailable(reason: string): Error {
  return Object.assign(new Error(`Não foi possível garantir exclusão entre processos para o upload: ${reason}`), {
    code: 'EUPLOADLOCKUNAVAILABLE',
  });
}

interface LockOwner {
  pid: number;
  timestamp: number;
}

function parseOwner(token: string): LockOwner | null {
  const match = /^(\d+):[0-9a-f-]{36}:(\d+)$/.exec(token);
  if (!match) return null;
  const pid = Number(match[1]);
  const timestamp = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
  return { pid, timestamp };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function waitForKernelLock(
  child: childProcess.ChildProcess,
  busyExitCode: number,
  reqPath: string,
): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      resolve(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((done) => {
          child.once('exit', () => done());
          child.once('error', () => done());
          child.stdin?.end();
        });
      });
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      stdout += String(chunk);
      const lines = stdout.split(/\r?\n/);
      if (lines.includes('LOCKED')) {
        finish();
        return;
      }
      if (lines.includes('BUSY')) finish(inProgress(reqPath));
    });
    child.stderr?.on('data', (chunk: string | Buffer) => { stderr += String(chunk); });
    child.once('error', (error) => finish(unavailable(error.message)));
    child.once('exit', (code) => {
      if (settled) return;
      if (code === busyExitCode) {
        finish(inProgress(reqPath));
        return;
      }
      finish(unavailable(stderr.trim() || `processo auxiliar encerrou antes de adquirir o lock (exit=${String(code)})`));
    });
  });
}

/** Kernel mutex is used only by stale-lock recovery, never on the normal PUT path. */
async function acquireRecoveryMutex(lockPath: string, key: string, reqPath: string): Promise<() => Promise<void>> {
  if (process.platform === 'win32') {
    const mutexName = `Local\\TeleVaultUploadRecovery_${key}`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$mutex = $null',
      '$owned = $false',
      'try {',
      `  $mutex = [System.Threading.Mutex]::new($false, '${mutexName}')`,
      '  try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }',
      "  if (-not $owned) { [Console]::Out.WriteLine('BUSY'); [Console]::Out.Flush(); exit 23 }",
      "  [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush()",
      '  while ([Console]::In.Read() -ne -1) { }',
      '} catch {',
      '  [Console]::Error.WriteLine($_.Exception.ToString())',
      '  exit 24',
      '} finally {',
      '  if ($owned -and $mutex) { try { $mutex.ReleaseMutex() } catch { } }',
      '  if ($mutex) { $mutex.Dispose() }',
      '}',
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = childProcess.spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return waitForKernelLock(child, 23, reqPath);
  }

  if (process.platform === 'linux' || process.platform === 'freebsd') {
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
    const helper = "process.stdout.write('LOCKED\\n'); process.stdin.resume(); process.stdin.once('end', () => process.exit(0));";
    const child = childProcess.spawn('flock', ['-n', lockPath, process.execPath, '-e', helper], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return waitForKernelLock(child, 1, reqPath);
  }

  throw unavailable(`plataforma ${process.platform} sem primitiva de recuperação implementada`);
}

/** Injectable seam (SOLID D): lets tests exercise recovery without spawning a real kernel mutex. */
export interface UploadOperationLockDeps {
  acquireRecoveryMutex?: (lockPath: string, key: string, reqPath: string) => Promise<() => Promise<void>>;
  processIsAlive?: (pid: number) => boolean;
  acquisitionTimeoutMs?: number;
  retryEveryMs?: number;
  maxRecoveryAttempts?: number;
  sleep?: (durationMs: number) => Promise<void>;
  now?: () => number;
}

/**
 * Typed error to surface at the deadline. Preserves the last real recovery
 * failure (e.g. EUPLOADLOCKUNAVAILABLE) instead of masking it with the generic
 * EUPLOADINPROGRESS; falls back to EUPLOADINPROGRESS when only lock-busy was seen.
 */
function deadlineError(reclaimFailure: (NodeJS.ErrnoException & { code?: string }) | null, reqPath: string): Error {
  if (reclaimFailure && reclaimFailure.code !== 'EUPLOADINPROGRESS') return reclaimFailure;
  return Object.assign(
    new Error(`Já existe uma publicação ativa para ${reqPath}; lock preservado por segurança.`),
    { code: 'EUPLOADINPROGRESS' },
  );
}

async function reclaimDeadLock(
  lockPath: string,
  key: string,
  reqPath: string,
  observedToken: string,
  deps?: UploadOperationLockDeps,
): Promise<boolean> {
  const acquireMutex = deps?.acquireRecoveryMutex ?? acquireRecoveryMutex;
  const isProcessAlive = deps?.processIsAlive ?? processIsAlive;
  const releaseRecovery = await acquireMutex(`${lockPath}.recovery`, key, reqPath);
  try {
    let currentToken: string;
    try {
      currentToken = await fs.promises.readFile(lockPath, 'utf8');
    } catch {
      return false;
    }
    if (currentToken !== observedToken) return false;
    const owner = parseOwner(currentToken);
    if (!owner || Date.now() - owner.timestamp <= staleAfterMs || isProcessAlive(owner.pid)) return false;

    // The recovery mutex serializes reclaimers. After this one rename, this
    // process never touches the canonical path again before releasing it.
    const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.promises.rename(lockPath, quarantine);
    } catch {
      return false;
    }
    await fs.promises.rm(quarantine, { force: true }).catch(() => {});
    return true;
  } finally {
    await releaseRecovery();
  }
}

/**
 * Cross-process PUT lock. Normal acquisition is an atomic hard-link operation;
 * the kernel mutex is spawned only to serialize recovery of a dead owner's lock.
 */
export async function acquireUploadOperationLock(
  lockPath: string,
  reqPath: string,
  deps?: UploadOperationLockDeps,
): Promise<() => Promise<void>> {
  const isProcessAlive = deps?.processIsAlive ?? processIsAlive;
  const timeoutMs = deps?.acquisitionTimeoutMs ?? acquisitionTimeoutMs;
  const retryMs = deps?.retryEveryMs ?? retryEveryMs;
  const attemptCap = Math.max(1, deps?.maxRecoveryAttempts ?? maxRecoveryAttempts);
  const wait = deps?.sleep ?? sleep;
  const now = deps?.now ?? Date.now;
  const normalizedPath = path.resolve(lockPath);
  const localKey = process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
  if (activeLocks.has(localKey)) throw inProgress(reqPath);
  activeLocks.add(localKey);

  try {
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
    const key = crypto.createHash('sha256').update(localKey).digest('hex');
    const deadline = now() + timeoutMs;
    // Hoisted: the last real recovery failure must survive across retry
    // iterations so a later generic EUPLOADINPROGRESS cannot hide it at the deadline.
    let lastReclaimFailure: (NodeJS.ErrnoException & { code?: string }) | null = null;
    let recoveryAttempts = 0;
    for (;;) {
      const token = `${process.pid}:${crypto.randomUUID()}:${now()}`;
      const candidate = `${lockPath}.${process.pid}.${crypto.randomUUID()}.candidate`;
      let handle: fs.promises.FileHandle | null = null;
      try {
        handle = await fs.promises.open(candidate, 'wx', 0o600);
        await handle.writeFile(token, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fs.promises.link(candidate, lockPath);
        await fs.promises.rm(candidate, { force: true }).catch(() => {});
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          try {
            if (await fs.promises.readFile(lockPath, 'utf8') !== token) return;
            const releasePath = `${lockPath}.release-${process.pid}-${crypto.randomUUID()}`;
            try {
              await fs.promises.rename(lockPath, releasePath);
              await fs.promises.rm(releasePath, { force: true });
            } catch {
              if (await fs.promises.readFile(lockPath, 'utf8') === token) {
                await fs.promises.rm(lockPath, { force: true });
              }
            }
          } catch {
            // Never remove a path whose ownership token no longer matches.
          } finally {
            activeLocks.delete(localKey);
          }
        };
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        await fs.promises.rm(candidate, { force: true }).catch(() => {});
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw unavailable((error as Error).message || String(error));

        let observedToken: string;
        try {
          observedToken = await fs.promises.readFile(lockPath, 'utf8');
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw unavailable((readError as Error).message || String(readError));
        }
        const owner = parseOwner(observedToken);
        if (owner && isProcessAlive(owner.pid)) throw inProgress(reqPath);
        let recoveryFailed = false;
        if (owner && now() - owner.timestamp > staleAfterMs) {
          try {
            if (await reclaimDeadLock(lockPath, key, reqPath, observedToken, deps)) continue;
          } catch (reclaimError) {
            // Lock-busy family (index-store): only permanent recovery failures
            // (code !== EUPLOADINPROGRESS) consume the backoff/attempt cap. A
            // transient busy keeps polling at the base delay until the deadline
            // (issue #249 criterion 1), and a later generic EUPLOADINPROGRESS
            // must not erase an earlier typed failure.
            recoveryFailed = true;
            const typed = reclaimError as NodeJS.ErrnoException & { code?: string };
            lastReclaimFailure = recordReclaimFailure(lastReclaimFailure, typed);
            if (isPermanentRecoveryFailure(typed)) recoveryAttempts += 1;
          }
        }
        if (!recoveryFailed) recoveryAttempts = 0;
        if (recoveryAttempts >= attemptCap) throw deadlineError(lastReclaimFailure, reqPath);
        if (now() >= deadline) throw deadlineError(lastReclaimFailure, reqPath);
        await wait(recoveryDelay(retryMs, recoveryAttempts));
      }
    }
  } catch (error) {
    activeLocks.delete(localKey);
    throw error;
  }
}
