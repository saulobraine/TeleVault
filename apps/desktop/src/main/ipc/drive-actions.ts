'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Engine } from '../../engine';
import type { NvmeCacheStats } from '../../engine/engine-types';
import type { DriveTargetOpener } from '../drive-target-opener';

export type FileContextActionName =
  | 'pin'
  | 'dehydrate'
  | 'verifyHash'
  | 'syncFolder'
  | 'deleteItem'
  | 'openInExplorer';

export interface DriveActionsContext {
  engine: Engine;
  driveOpener: DriveTargetOpener;
}

const VALID_ACTIONS = new Set<FileContextActionName>([
  'pin',
  'dehydrate',
  'verifyHash',
  'syncFolder',
  'deleteItem',
  'openInExplorer',
]);

/** Validates and normalizes a SyncRoot/Drive relative path, rejecting any traversal or OS prefix. */
export function normalizeSafeRelativePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') {
    throw new Error('Caminho inválido.');
  }
  if (rawPath.includes('\0') || rawPath.includes(':') || rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
    throw new Error('Caminho fora do SyncRoot.');
  }
  const trimmed = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    throw new Error('Caminho vazio.');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('Caminho contém segmento inválido.');
    }
  }
  return segments.join('/');
}

/** Returns NVMe hydration allocation stats in CFAPI mode, or safe fallback stats in rclone mode. */
export async function handleNvmeCacheStats(ctx: DriveActionsContext): Promise<NvmeCacheStats> {
  const nativeMount = ctx.engine._nativeMount;
  if (nativeMount?.running && typeof nativeMount.getCacheStats === 'function') {
    return nativeMount.getCacheStats();
  }
  const maxCacheBytes = Math.max(1, Number(ctx.engine.config?.cacheSizeGB) || 10) * 1024 * 1024 * 1024;
  return {
    mode: 'rclone',
    totalAllocatedBytes: 0,
    maxCacheBytes,
    hydratedCount: 0,
    hydratedFiles: [],
  };
}

/** Dehydrates clean unpinned placeholders in CFAPI mode, or clears previews in rclone mode. */
export async function handleNvmeCacheClear(
  ctx: DriveActionsContext,
): Promise<{ evictedCount: number; freedBytes: number; mode?: string }> {
  const nativeMount = ctx.engine._nativeMount;
  if (nativeMount?.running && typeof nativeMount.clearCache === 'function') {
    return nativeMount.clearCache();
  }
  if (typeof ctx.engine.limparPrevias === 'function') {
    await ctx.engine.limparPrevias();
  }
  return { evictedCount: 0, freedBytes: 0, mode: 'rclone' };
}

async function deleteDriveItem(ctx: DriveActionsContext, relPath: string): Promise<{ ok: boolean; path: string }> {
  const index = ctx.engine.index;
  const normalized = `/${relPath}`;
  if (index && typeof index.get === 'function') {
    const node = index.get(normalized);
    if (node && typeof index.remove === 'function') {
      index.remove(normalized);
    }
  }
  const nativeMount = ctx.engine._nativeMount;
  if (nativeMount?.running && typeof nativeMount.performFileAction === 'function') {
    await nativeMount.performFileAction('syncFolder', relPath).catch(() => {});
  }
  return { ok: true, path: relPath };
}

/** Executes a context-menu action on a validated Drive path. */
export async function handleFileContextAction(
  ctx: DriveActionsContext,
  payload: { action?: unknown; path?: unknown },
): Promise<Record<string, unknown>> {
  const action = String(payload?.action || '') as FileContextActionName;
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Ação de arquivo não suportada: ${action}`);
  }
  const relPath = normalizeSafeRelativePath(payload?.path);

  if (action === 'pin' || action === 'dehydrate') {
    const nativeMount = ctx.engine._nativeMount;
    if (!nativeMount?.running || typeof nativeMount.performFileAction !== 'function') {
      throw new Error('Ação disponível apenas no modo nativo (CFAPI).');
    }
    return nativeMount.performFileAction(action, relPath);
  }

  if (action === 'syncFolder') {
    if (typeof ctx.engine.sincronizar === 'function') {
      await ctx.engine.sincronizar();
    }
    return { ok: true, action, path: relPath };
  }

  if (action === 'verifyHash') {
    const result = typeof ctx.engine.verificarIntegridade === 'function'
      ? await ctx.engine.verificarIntegridade({ verificarRemoto: true })
      : { ok: true };
    return { ok: true, action, path: relPath, result };
  }

  if (action === 'deleteItem') {
    const deleted = await deleteDriveItem(ctx, relPath);
    return { ...deleted, action };
  }

  if (typeof ctx.driveOpener?.openDriveFolder === 'function') {
    await ctx.driveOpener.openDriveFolder(relPath);
    return { ok: true, action, path: relPath };
  }
  const syncRoot = String(ctx.engine.config?.syncRootPath || '');
  if (!syncRoot || !fs.existsSync(syncRoot)) {
    throw new Error('Pasta do Drive não encontrada.');
  }
  const full = path.resolve(syncRoot, relPath);
  return { ok: true, action, path: full };
}
