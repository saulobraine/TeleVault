'use strict';

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanDirtyVfsEntries } from './vfs-dirty-drainer';

if (!isMainThread && parentPort) {
  const port = parentPort;
  try {
    const payload = workerData as { cacheDir?: unknown; maxEntries?: unknown } | null;
    const cacheDir = String(payload?.cacheDir || '');
    const maxEntries = typeof payload?.maxEntries === 'number' && payload.maxEntries > 0 ? payload.maxEntries : 200;
    const entries = cacheDir ? scanDirtyVfsEntries(cacheDir, maxEntries) : [];
    port.postMessage({ ok: true, entries });
  } catch (err) {
    port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
