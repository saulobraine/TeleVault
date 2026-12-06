'use strict';

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanDirtyVfsEntries } from './vfs-dirty-drainer';

if (!isMainThread && parentPort) {
  const port = parentPort;
  try {
    const cacheDir = String((workerData as { cacheDir?: unknown } | null)?.cacheDir || '');
    const entries = cacheDir ? scanDirtyVfsEntries(cacheDir) : [];
    port.postMessage({ ok: true, entries });
  } catch (err) {
    port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
