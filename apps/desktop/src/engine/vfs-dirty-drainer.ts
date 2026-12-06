'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { WEBDAV_CACHE_DIR_RE } from '../mount/constants';

export interface DirtyVfsEntry {
  metaPath: string;
  dataPath: string;
  remotePath: string;
}

export interface VfsDirtyDrainerOptions {
  getCacheDir: () => string;
  uploadFile: (entry: DirtyVfsEntry) => Promise<void>;
  maxConcurrent?: number;
  log?: (...args: unknown[]) => void;
  onProgress?: () => void;
}

function buildRemotePath(relFromMetaRoot: string): string | null {
  const segments = relFromMetaRoot.split(/[\\/]+/).filter(Boolean);
  if (segments.length > 0 && WEBDAV_CACHE_DIR_RE.test(segments[0])) {
    segments.shift();
  }
  if (segments.length === 0) return null;
  return `/${segments.join('/')}`;
}

function tryReadDirtyFlag(metaPath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { Dirty?: unknown };
    return parsed?.Dirty === true;
  } catch {
    return false;
  }
}

/**
 * Scans `cache/vfsMeta` using literal `fs.readdirSync` calls (safe with `[...]`
 * in filenames) and returns all `Dirty: true` entries whose local data file exists.
 */
export function scanDirtyVfsEntries(cacheDir: string): DirtyVfsEntry[] {
  const vfsMetaRoot = path.join(cacheDir, 'vfsMeta');
  const vfsDataRoot = path.join(cacheDir, 'vfs');
  if (!fs.existsSync(vfsMetaRoot)) return [];

  const results: DirtyVfsEntry[] = [];
  const stack = [vfsMetaRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const fullMetaPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(fullMetaPath);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!tryReadDirtyFlag(fullMetaPath)) continue;

      const relFromMeta = path.relative(vfsMetaRoot, fullMetaPath);
      const dataPath = path.join(vfsDataRoot, relFromMeta);
      try {
        if (!fs.existsSync(dataPath) || !fs.statSync(dataPath).isFile()) continue;
      } catch {
        continue;
      }
      const remotePath = buildRemotePath(relFromMeta);
      if (!remotePath) continue;
      results.push({ metaPath: fullMetaPath, dataPath, remotePath });
    }
  }
  return results;
}

/** Marks a `vfsMeta` JSON file as `Dirty: false` atomically (with direct fallback). */
export function markVfsEntryClean(metaPath: string): void {
  const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
  parsed.Dirty = false;
  const serialized = JSON.stringify(parsed);
  const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, metaPath);
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    fs.writeFileSync(metaPath, serialized, 'utf8');
  }
}

/** Drains pending `cache/vfsMeta` dirty uploads through DriveServer with bounded concurrency. */
export class VfsDirtyDrainer {
  private readonly _opts: VfsDirtyDrainerOptions;
  private _runningPromise: Promise<void> | null = null;
  private _stopped = false;

  constructor(opts: VfsDirtyDrainerOptions) {
    this._opts = opts;
  }

  trigger(): Promise<void> {
    if (this._stopped) return Promise.resolve();
    if (this._runningPromise) return this._runningPromise;
    this._runningPromise = this._drain().finally(() => {
      this._runningPromise = null;
    });
    return this._runningPromise;
  }

  stop(): void {
    this._stopped = true;
  }

  private async _drain(): Promise<void> {
    const cacheDir = this._opts.getCacheDir();
    const queue = scanDirtyVfsEntries(cacheDir);
    if (queue.length === 0) return;

    this._opts.log?.(`[vfs-drain] ${queue.length} arquivo(s) pendente(s) em vfsMeta; iniciando envio.`);
    const concurrency = Math.max(1, Math.min(4, Number(this._opts.maxConcurrent) || 4));
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (!this._stopped) {
        const idx = cursor++;
        if (idx >= queue.length) return;
        const entry = queue[idx];
        try {
          await this._opts.uploadFile(entry);
          markVfsEntryClean(entry.metaPath);
          this._opts.onProgress?.();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this._opts.log?.(`[vfs-drain] falha ao enviar ${entry.remotePath}: ${msg}`);
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
    await Promise.all(workers);
  }
}
