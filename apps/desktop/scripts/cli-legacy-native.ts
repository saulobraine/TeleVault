'use strict';
// Legacy native safe-open (P1-3 option B) extracted from televault-cli.ts.
// Behavior-preserving move: single-open collect-once via the stdio-v1 helper,
// spill-to-TEMP for large parts, verify-gated publish. The authored-error
// factory (userError) stays in televault-cli.ts and is injected by the caller;
// the dynamic import of safe-open-helper-client is preserved at the use point.
import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');

/**
 * P1-3 option B (TEMP prototype): native single-open collect-once source.
 * Opens ONCE through the stdio-v1 helper (no-reparse handle), streams the
 * whole body a single time collecting digest + per-part ranges WITHOUT
 * holding the whole file in RAM: parts at or below `spillThresholdBytes`
 * stay in memory; larger parts spill to TEMP files under `spillDir` and are
 * read back per part. `verifyUnchanged()` resolves true only after the
 * helper VERIFY ok at EOF. Helper-missing/truncation/verify-fail reject
 * typed BEFORE any range is exposed — never a FileHandle/path fallback.
 */
export interface LegacyNativeRange {
  readonly partIndex: number;
  readonly start: number;
  readonly endExclusive: number;
}

export interface LegacyNativeSource {
  readonly size: number;
  readonly sha256: string;
  getPart(partIndex: number): Promise<Buffer>;
  verifyUnchanged(): Promise<boolean>;
  close(): Promise<void>;
}

export interface LegacyNativeSafeOpenOptions {
  readonly helperPath: string;
  readonly canonicalRoot: string;
  readonly timeoutMs?: number;
  readonly log?: (...args: unknown[]) => void;
  readonly spillDir: string;
  readonly spillThresholdBytes?: number;
  readonly spawnImpl?: Parameters<typeof import('../src/cfapi/safe-open-helper-client').openSafeFileViaHelper>[0]['spawnImpl'];
  readonly existsSync?: (target: string) => boolean;
}

function trackNativeVerification(stream: NodeJS.ReadableStream): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    stream.once('end', () => settle(true));
    stream.once('error', () => settle(false));
    stream.once('close', () => settle(false));
  });
}

export async function createLegacyNativeSafeOpen(
  options: LegacyNativeSafeOpenOptions,
  absPath: string,
  ranges: readonly LegacyNativeRange[],
): Promise<LegacyNativeSource> {
  const { openSafeFileViaHelper, SafeOpenHelperUnavailableError } = await import('../src/cfapi/safe-open-helper-client');
  const opened = await openSafeFileViaHelper({
    helperPath: options.helperPath,
    canonicalRoot: options.canonicalRoot,
    timeoutMs: options.timeoutMs,
    log: options.log,
    spawnImpl: options.spawnImpl,
    existsSync: options.existsSync,
  }, absPath);
  // Plan validation before collecting anything.
  let prevEnd = 0;
  for (const range of ranges) {
    if (range.start !== prevEnd || range.endExclusive < range.start || range.endExclusive > opened.size) {
      throw new SafeOpenHelperUnavailableError('invalid-range-plan');
    }
    prevEnd = range.endExclusive;
  }
  if (ranges.length > 0 && prevEnd !== opened.size) {
    throw new SafeOpenHelperUnavailableError('invalid-range-plan');
  }
  const threshold = Math.max(0, options.spillThresholdBytes ?? 16 * 1024 * 1024);
  const verified = trackNativeVerification(opened.stream);
  const hash = crypto.createHash('sha256');
  await fs.promises.mkdir(options.spillDir, { recursive: true });
  const inMemory = new Map<number, Buffer>();
  const spilled = new Map<number, string>();
  const spillPaths: string[] = [];
  let pos = 0;
  let idx = 0;
  let current: Buffer[] = [];
  let currentBytes = 0;
  let spillStream: fs.WriteStream | null = null;
  let spillPath = '';
  const flushCurrent = async (): Promise<void> => {
    const range = ranges[idx];
    const joined = Buffer.concat(current);
    current = [];
    currentBytes = 0;
    if (spillStream) {
      await new Promise<void>((resolve, reject) => {
        spillStream?.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      spillStream = null;
      spilled.set(range.partIndex, spillPath);
      return;
    }
    if (joined.length > threshold) {
      spillPath = path.join(options.spillDir, `tv-p13-part-${process.pid}-${range.partIndex}-${crypto.randomBytes(4).toString('hex')}.bin`);
      spillPaths.push(spillPath);
      await fs.promises.writeFile(spillPath, joined);
      spilled.set(range.partIndex, spillPath);
      return;
    }
    inMemory.set(range.partIndex, joined);
  };
  try {
    for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      hash.update(buf);
      let off = 0;
      while (off < buf.length && idx < ranges.length) {
        const range = ranges[idx];
        const s = Math.max(0, range.start - (pos + off));
        const e = Math.min(buf.length - off, range.endExclusive - (pos + off));
        const slice = buf.subarray(off + s, off + e);
        if (slice.length > 0) {
          if (spillStream) {
            if (!spillStream.write(slice)) {
              await new Promise<void>((resolve) => spillStream?.once('drain', resolve));
            }
          } else if (currentBytes + slice.length > threshold) {
            // Spill this part: open its TEMP file, flush buffered head, stream rest.
            spillPath = path.join(options.spillDir, `tv-p13-part-${process.pid}-${range.partIndex}-${crypto.randomBytes(4).toString('hex')}.bin`);
            spillPaths.push(spillPath);
            spillStream = fs.createWriteStream(spillPath);
            for (const head of current) spillStream.write(head);
            current = [];
            currentBytes = 0;
            if (!spillStream.write(slice)) {
              await new Promise<void>((resolve) => spillStream?.once('drain', resolve));
            }
          } else {
            current.push(Buffer.from(slice));
            currentBytes += slice.length;
          }
        }
        off += e;
        if (pos + off >= range.endExclusive) {
          await flushCurrent();
          idx++;
        }
      }
      pos += buf.length;
    }
  } catch (error) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    if (error instanceof SafeOpenHelperUnavailableError) throw error;
    throw new SafeOpenHelperUnavailableError('io-failed');
  }
  if (pos !== opened.size || idx !== ranges.length) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    throw new SafeOpenHelperUnavailableError('truncated-native-read');
  }
  if (!(await verified)) {
    await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    throw new SafeOpenHelperUnavailableError('verify-mismatch');
  }
  let closed = false;
  return {
    size: opened.size,
    sha256: hash.digest('hex'),
    getPart: async (partIndex: number) => {
      const mem = inMemory.get(partIndex);
      if (mem) return mem;
      const spilledPath = spilled.get(partIndex);
      if (spilledPath) return fs.promises.readFile(spilledPath);
      throw new SafeOpenHelperUnavailableError('invalid-range-plan');
    },
    verifyUnchanged: () => verified,
    close: async () => {
      if (closed) return;
      closed = true;
      await Promise.all(spillPaths.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
    },
  };
}

/**
 * P1-3 option B entrypoint binding (TEMP prototype wiring, NOT used by runCli
 * yet): adapts createLegacyNativeSafeOpen to the deps capability shape.
 * Parts are consumed ON DEMAND via getPart (one part in RAM at a time, the
 * reader's working set) — the capability never materializes the whole parts
 * map, which would nullify the spill design. `canonicalRoot` is the real
 * containment root (CLI dataDir/sync root resolved by the entrypoint), NOT
 * path.dirname(localPath): a reparse ancestor above the dirname must stay
 * denied by the helper. Spill files are cleaned on close().
 */
export type LegacyNativeOpenCapability = (localPath: string, ranges: ReadonlyArray<{ partIndex: number; start: number; endExclusive: number }>) => Promise<{
  size: number;
  sha256: string;
  getPart(partIndex: number): Promise<Buffer>;
  verifyUnchanged(): Promise<boolean>;
  close(): Promise<void>;
}>;

export function createLegacyNativeSafeOpenCapability(
  options: Omit<LegacyNativeSafeOpenOptions, 'canonicalRoot' | 'spillDir'> & { canonicalRoot: string; spillDirFor?: (localPath: string) => string; userError?: (message: string) => Error },
): LegacyNativeOpenCapability {
  const canonicalRoot = path.resolve(options.canonicalRoot);
  return async (localPath, ranges) => {
    const resolvedSource = path.resolve(localPath);
    const rel = path.relative(canonicalRoot, resolvedSource);
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
      // Outside the canonical dataDir the legacy path fails closed and
      // points at sync-bidirectional (whose SyncRoot containment is the
      // supported route) instead of leaking a helper-internal token.
      throw (options.userError ?? ((message: string) => new Error(message)))('upload legado fora da raiz canonica (dataDir): use sync-bidirectional com a SyncRoot correspondente; nenhum arquivo foi lido, enviado ou gravado no indice.');
    }
    const source = await createLegacyNativeSafeOpen(
      {
        ...options,
        canonicalRoot,
        spillDir: options.spillDirFor ? options.spillDirFor(localPath) : path.join(os.tmpdir(), `tv-p13-native-${process.pid}`),
      },
      resolvedSource,
      ranges,
    );
    return {
      size: source.size,
      sha256: source.sha256,
      getPart: (partIndex) => source.getPart(partIndex),
      verifyUnchanged: () => source.verifyUnchanged(),
      close: () => source.close(),
    };
  };
}
