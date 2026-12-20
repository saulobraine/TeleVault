'use strict';

import * as http from 'node:http';
import type { Engine } from '../../engine';
import { encodeRemotePath } from '../../cfapi/upload-bridge';
import type { DriveTargetOpener } from '../drive-target-opener';
import { normalizeContextPath } from '../../cfapi/context-actions';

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
  bootstrap?: {
    getCfApiRuntime(): {
      syncDriveScope(relPath: string): Promise<Record<string, unknown>>;
      deleteDriveItem(relPath: string, deleteRemote: () => Promise<void>): Promise<{
        ok: boolean; action: 'deleteItem'; path: string; itemType: 'file' | 'dir';
        deletedCount: number; retainedLocalCount: number;
      }>;
    } | null;
  };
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
  return normalizeContextPath(rawPath);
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

async function deleteDriveItem(
  ctx: DriveActionsContext,
  relPath: string,
): Promise<Record<string, unknown>> {
  const indexPath = `/${relPath}`;
  const node = ctx.engine.index.get(indexPath);
  if (!node || (node.type !== 'file' && node.type !== 'dir')) {
    throw new Error('Item nao encontrado no cofre.');
  }
  if (ctx.engine.vaultStatus() !== 'desbloqueado') {
    throw new Error('Desbloqueie o cofre antes de excluir itens.');
  }
  const server = ctx.engine.server;
  const port = Number(server?.port || 0);
  if (!port) throw new Error('Servidor do cofre indisponivel para exclusao.');
  const descendants = ctx.engine.index.allNodes().filter((entry) =>
    entry.path === indexPath || entry.path.startsWith(`${indexPath}/`),
  );
  if (descendants.length === 0) throw new Error('Item nao encontrado no cofre.');

  const deleteRemote = async (): Promise<void> => new Promise<void>((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {};
    const token = String(server?.token || '');
    if (token) headers.Authorization = `Bearer ${token}`;
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'DELETE',
      path: encodeRemotePath(indexPath),
      headers,
    }, (response) => {
      response.resume();
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) {
        resolve();
        return;
      }
      reject(new Error(`Falha ao excluir item do cofre (HTTP ${status}).`));
    });
    request.setTimeout(30_000, () => request.destroy(new Error('Tempo esgotado ao excluir item do cofre.')));
    request.on('error', reject);
    request.end();
  });

  const mountedMode = (ctx.engine.state().mounted as { mode?: string } | null | undefined)?.mode;
  if (mountedMode === 'cfapi') {
    const runtime = ctx.bootstrap?.getCfApiRuntime();
    if (!runtime) throw new Error('Runtime CFAPI indisponivel para remover placeholders com seguranca.');
    const result = await runtime.deleteDriveItem(relPath, deleteRemote);
    if (!result.ok) {
      throw new Error(`Item removido do cofre; ${result.retainedLocalCount} item(ns) local(is) com alteracoes foram preservados para revisao.`);
    }
    return { ...result };
  }

  await deleteRemote();
  return { ok: true, action: 'deleteItem', path: relPath, itemType: node.type, deletedCount: descendants.length };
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
    return { ...await nativeMount.performFileAction(action, relPath) };
  }

  if (action === 'syncFolder') {
    const runtime = ctx.bootstrap?.getCfApiRuntime();
    if (!runtime) {
      throw new Error('Sincronização por pasta disponível apenas quando a pasta Cloud Files está conectada.');
    }
    return runtime.syncDriveScope(relPath);
  }

  if (action === 'verifyHash') {
    const indexPath = `/${relPath}`;
    const node = ctx.engine.index.get(indexPath);
    if (!node || (node.type !== 'file' && node.type !== 'dir')) {
      throw new Error('Item nao encontrado no indice do cofre.');
    }
    if (typeof ctx.engine.verificarIntegridade !== 'function') {
      throw new Error('Verificacao de integridade indisponivel.');
    }
    const result = await ctx.engine.verificarIntegridade({ verificarRemoto: true, scopePath: indexPath });
    const firstError = Array.isArray(result.errors) ? result.errors[0] : undefined;
    return {
      ok: result.ok,
      ...(firstError ? { error: `${firstError.path}: ${firstError.reason}` } : {}),
      action,
      path: relPath,
      itemType: node.type,
      result,
    };
  }

  if (action === 'deleteItem') {
    const deleted = await deleteDriveItem(ctx, relPath);
    return { ...deleted, action };
  }

  if (typeof ctx.driveOpener?.openDriveItemInExplorer !== 'function') {
    throw new Error('Abertura no Explorador indisponível nesta integração.');
  }
  const opened = await ctx.driveOpener.openDriveItemInExplorer(relPath);
  if (!opened.ok) throw new Error(opened.error || 'Não foi possível abrir o item no Explorador.');
  return { ok: true, action, path: relPath };
}
