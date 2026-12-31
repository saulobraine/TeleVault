'use strict';

import { performance } from 'node:perf_hooks';
import { LocalRootStore } from '../src/local-sync/folder-store';
import { LocalFolderSyncManager } from '../src/local-sync/manager';
import type { LocalRootConfig, LocalSyncFsAdapter, LocalSyncRemoteClient } from '../src/local-sync/types';

const FILES_PER_ROOT = 12;
const UPLOAD_DELAY_MS = 25;

function createMemoryFs(rootPaths: string[], files: string[]): LocalSyncFsAdapter {
  const roots = new Map(rootPaths.map((rootPath, index) => [rootPath.toLowerCase(), index]));
  const entries = new Map(rootPaths.map((rootPath) => [rootPath.toLowerCase(), [] as Array<{
    name: string;
    isDirectory: boolean;
    isFile: boolean;
    isSymbolicLink: boolean;
  }>]));
  const metadata = new Map<string, { size: number; mtimeMs: number }>();

  for (const rootPath of rootPaths) {
    for (let index = 0; index < FILES_PER_ROOT; index += 1) {
      const absolutePath = rootPath + '\\' + index + '.bin';
      entries.get(rootPath.toLowerCase())?.push({
        name: index + '.bin',
        isDirectory: false,
        isFile: true,
        isSymbolicLink: false,
      });
      metadata.set(absolutePath.toLowerCase(), { size: 1024 + index, mtimeMs: 1000 + index });
      files.push(absolutePath);
    }
  }

  return {
    async exists(targetPath: string): Promise<boolean> {
      const key = targetPath.toLowerCase();
      return roots.has(key) || metadata.has(key);
    },
    async lstat(targetPath: string) {
      const key = targetPath.toLowerCase();
      const rootIndex = roots.get(key);
      if (rootIndex !== undefined) {
        return {
          isDirectory: true,
          isFile: false,
          isSymbolicLink: false,
          dev: 1,
          ino: rootIndex + 1,
          size: 0,
          mtimeMs: 0,
        };
      }
      const file = metadata.get(key);
      if (!file) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return { isDirectory: false, isFile: true, isSymbolicLink: false, ...file };
    },
    async readdir(targetPath: string) {
      return entries.get(targetPath.toLowerCase()) ?? [];
    },
    async realpath(targetPath: string) {
      return targetPath;
    },
    async readFile() {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
    async mkdir() {},
    async writeFile() {},
    async removeFile() {},
  };
}

async function measure(rootCount: number, limit: number) {
  const rootPaths = Array.from({ length: rootCount }, (_unused, index) => 'D:\\BenchRoot' + index);
  const files: string[] = [];
  const fsAdapter = createMemoryFs(rootPaths, files);
  let roots: LocalRootConfig[] = [];
  const store = new LocalRootStore({
    getRoots: () => roots,
    saveRoots: (next) => { roots = next; },
    getProtectedRoots: () => ['C:\\data'],
    hostname: 'BENCHMARK',
    systemDrive: 'C:',
  });
  const configs = rootPaths.map((localPath) => store.add({ localPath, mode: 'backup' }));
  let active = 0;
  let maximumActive = 0;
  let uploaded = 0;
  const remote: LocalSyncRemoteClient = {
    async listFiles() { return []; },
    async uploadFile() {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => setTimeout(resolve, UPLOAD_DELAY_MS));
      active -= 1;
      uploaded += 1;
    },
    async downloadFile() {},
    async deleteFile() {},
    async deletePrefix() { return true; },
  };
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter,
    watchFactory: () => ({ close() {} }),
    getMaxConcurrent: () => limit,
  });

  const startedAt = performance.now();
  await Promise.all(configs.map((root) => manager.syncRoot(root.id)));
  const elapsedMs = performance.now() - startedAt;
  await manager.stop();

  if (maximumActive > limit) {
    throw new Error('Global upload ceiling exceeded: ' + maximumActive + ' > ' + limit);
  }
  if (uploaded !== rootCount * FILES_PER_ROOT) {
    throw new Error('Incomplete benchmark: ' + uploaded + ' uploads');
  }
  return {
    roots: rootCount,
    files: uploaded,
    limit,
    peakActive: maximumActive,
    elapsedMs: Number(elapsedMs.toFixed(1)),
  };
}

async function main(): Promise<void> {
  const results = [];
  for (const rootCount of [1, 3]) {
    for (const limit of [1, 2, 4]) {
      results.push(await measure(rootCount, limit));
    }
  }
  const baselines = new Map(results.filter((result) => result.limit === 1)
    .map((result) => [result.roots, result.elapsedMs]));
  const output = results.map((result) => ({
    ...result,
    speedupVsLimitOne: Number(((baselines.get(result.roots) ?? result.elapsedMs) / result.elapsedMs).toFixed(2)),
  }));
  process.stdout.write(JSON.stringify({
    uploadDelayMs: UPLOAD_DELAY_MS,
    filesPerRoot: FILES_PER_ROOT,
    results: output,
  }, null, 2) + '\n');
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.stack : String(error)) + '\n');
  process.exitCode = 1;
});
