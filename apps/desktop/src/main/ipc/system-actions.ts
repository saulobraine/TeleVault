'use strict';

import { app, dialog, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Engine } from '../../engine';
import type { AutoStartService } from '../auto-start-service';
import { isValidSyncRoot, type ApplicationBootstrap } from '../application-bootstrap';
import type { DriveTargetOpener } from '../drive-target-opener';
import type { SyncPlanRequest } from '../../cfapi/sync-planner';
import type { SyncJobDryRunResult, SyncJobSnapshot, SyncJobStartResult, SyncJobPreviewResult } from '../../cfapi/sync-jobs';
import { ThumbnailService, resolveLocalThumbnailPath, thumbnailVersion } from '../thumbnail-service';

export interface IpcContext {
  engine: Engine;
  driveOpener: DriveTargetOpener;
  autoStart: AutoStartService;
  bootstrap: ApplicationBootstrap;
}

const thumbnailServices = new WeakMap<Engine, ThumbnailService>();

export async function handleFileThumbnail(ctx: IpcContext, rawPath: string, signal?: AbortSignal) {
  let service = thumbnailServices.get(ctx.engine);
  if (!service) {
    service = new ThumbnailService({
      getIndexNode: (indexPath) => {
        const node = ctx.engine.index.get(indexPath);
        return node ? {
          type: node.type,
          parts: node.parts,
          fileId: node.fileId,
          size: node.size,
          mtime: node.mtime,
        } : null;
      },
      getTelegram: () => ctx.engine.tg,
      getLocalPath: (relPath) => {
        const mount = ctx.engine._resolveMountedState();
        // rclone exposes remote-backed files; opening a path could fetch the original.
        // Only the native SyncRoot can prove an ordinary local non-placeholder path.
        if (!mount || mount.mode !== 'cfapi' || !mount.mountPath) return null;
        return resolveLocalThumbnailPath(mount.mountPath, relPath);
      },
      isPlaceholder: async (relPath) => {
        const mount = ctx.engine._resolveMountedState();
        if (mount?.mode !== 'cfapi') return mount ? false : null;
        return await ctx.bootstrap.getCfApiRuntime()?.isPlaceholder(relPath) ?? null;
      },
    });
    thumbnailServices.set(ctx.engine, service);
  }
  const result = await service.get(rawPath, signal);
  return result.ok
    ? { found: true, version: result.version, dataUrl: result.dataUrl, source: result.source }
    : { found: false, reason: result.reason };
}

export async function handleOpenLegacyProfileFolder(ctx: IpcContext): Promise<{ opened: boolean; error?: string }> {
  const legacyPath = ctx.bootstrap.getLegacyUserDataPath();
  if (!legacyPath) return { opened: false, error: 'Nenhum perfil anterior foi redirecionado.' };
  const openError = await shell.openPath(legacyPath);
  if (openError) {
    ctx.engine.log('openLegacyProfileFolder: ' + openError);
    return { opened: false, error: 'Não foi possível abrir a pasta do perfil anterior.' };
  }
  return { opened: true };
}

export async function handleWinMinimize(ctx: IpcContext): Promise<{ ok: boolean }> {
  ctx.bootstrap._mainWindow?.minimize();
  return { ok: true };
}

export async function handleWinMaximize(ctx: IpcContext): Promise<{ ok: boolean }> {
  const win = ctx.bootstrap._mainWindow;
  if (win) {
    if (win.isMaximized()) {
      win.unmaximize();
      return { ok: true };
    }
    win.maximize();
  }
  return { ok: true };
}

export async function handleWinClose(ctx: IpcContext): Promise<{ ok: boolean }> {
  ctx.bootstrap._mainWindow?.close();
  return { ok: true };
}

export async function handleVerificarIntegridade(
  ctx: IpcContext,
  opts?: { verificarRemoto?: boolean },
): Promise<ReturnType<Engine['verificarIntegridade']>> {
  return ctx.engine.verificarIntegridade(opts);
}

export async function handleLimparHistoricoTransferencias(
  ctx: IpcContext,
): Promise<ReturnType<Engine['limparHistoricoTransferencias']>> {
  return ctx.engine.limparHistoricoTransferencias();
}

export async function handlePausarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.pauseTransfer === 'function') {
    return { ok: server.pauseTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta pausa.' };
}

export async function handleRetomarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.resumeTransfer === 'function') {
    return { ok: server.resumeTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta retomada.' };
}

export async function handleCancelarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.cancelTransfer === 'function') {
    return { ok: server.cancelTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta cancelamento.' };
}

export async function handleRetentarParteTransferencia(
  ctx: IpcContext,
  id: string,
  partIndex: number,
): Promise<{ ok: boolean; error?: string }> {
  if (!Number.isInteger(partIndex) || partIndex < 0) {
    return { ok: false, error: 'Índice de parte inválido.' };
  }
  const server = ctx.engine.server;
  if (!server || typeof server.retryTransferPart !== 'function') {
    return {
      ok: false,
      error: 'Reenvio de uma parte isolada não é suportado: a parte já foi descartada. Use "Sincronizar" para reenviar o arquivo a partir do checkpoint.',
    };
  }
  const retried = server.retryTransferPart(id, partIndex);
  if (!retried) {
    return { ok: false, error: `Não foi possível reenviar a parte ${partIndex + 1}: a transferência não está mais ativa.` };
  }
  return { ok: true };
}

export async function handleExportarLogs(ctx: IpcContext): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const { filePath } = await dialog.showSaveDialog(ctx.bootstrap._mainWindow!, {
      title: 'Exportar logs',
      defaultPath: path.join(app.getPath('downloads'), 'televault-logs.txt'),
      filters: [{ name: 'Text Files', extensions: ['txt'] }],
    });
    if (!filePath) return { ok: false, error: 'Cancelado pelo usuário.' };
    const logs = (ctx.engine.state().log as string[] | undefined) || [];
    await fs.promises.writeFile(filePath, logs.join('\n'), 'utf8');
    return { ok: true, path: filePath };
  } catch (err: unknown) {
    ctx.engine.log('exportarLogs: ' + String(err));
    return { ok: false, error: 'Não foi possível exportar os logs.' };
  }
}

export async function handleAuditoriaEventos(
  ctx: IpcContext,
  opts?: Record<string, unknown>,
): Promise<ReturnType<Engine['auditoriaEventos']>> {
  return ctx.engine.auditoriaEventos(opts);
}

export async function handleAuditoriaVerificar(
  ctx: IpcContext,
  id: string,
): Promise<ReturnType<Engine['auditoriaVerificar']>> {
  return ctx.engine.auditoriaVerificar(id);
}

export async function handleAuditoriaExportar(
  ctx: IpcContext,
  opts?: Record<string, unknown>,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const { filePath } = await dialog.showSaveDialog(ctx.bootstrap._mainWindow!, {
      title: 'Exportar auditoria',
      defaultPath: path.join(app.getPath('downloads'), 'televault-auditoria.json'),
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
    });
    if (!filePath) return { ok: false, error: 'Cancelado pelo usuário.' };
    const events = ctx.engine.auditoriaEventos(opts);
    await fs.promises.writeFile(filePath, JSON.stringify(events, null, 2), 'utf8');
    return { ok: true, path: filePath };
  } catch (err: unknown) {
    ctx.engine.log('auditoriaExportar: ' + String(err));
    return { ok: false, error: 'Não foi possível exportar a auditoria.' };
  }
}

export async function handleCheckForUpdates(): Promise<{ state: string; version: string | null; error: string | null }> {
  const { checkForUpdates } = await import('../../updater');
  return checkForUpdates();
}

export async function handleInstallUpdate(): Promise<{ ok: boolean }> {
  const { installUpdate } = await import('../../updater');
  installUpdate();
  return { ok: true };
}

export async function handleEscolherSyncRoot(ctx: IpcContext): Promise<{ cancelled: boolean; path?: string }> {
  const current = String(ctx.engine.config.syncRootPath || '');
  const res = await dialog.showOpenDialog(ctx.bootstrap._mainWindow!, {
    title: 'Escolher pasta sincronizada do TeleVault',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: current || app.getPath('home'),
  });
  if (res.canceled || !res.filePaths.length) return { cancelled: true };
  return { cancelled: false, path: res.filePaths[0] };
}

/** Lists one directory of the drive index for the file browser. */
export async function handleForceLocalCloudSync(ctx: IpcContext): Promise<{ status: 'completed' | 'busy' }> {
  const runtime = ctx.bootstrap.getCfApiRuntime();
  if (!runtime) throw new Error('O serviço Cloud Files ainda não está pronto.');
  const status = await runtime.forceLocalScan();
  if (status === 'unavailable') throw new Error('A pasta Cloud Files não está conectada.');
  if (status === 'failed') throw new Error('A verificação local falhou; nenhum snapshot incompleto foi marcado como concluído.');
  if (status === 'stopped') throw new Error('A verificação local foi cancelada antes de concluir.');
  return { status };
}

export async function handlePreviewDriveSync(
  ctx: IpcContext,
  request: SyncPlanRequest & { dryRun?: boolean },
): Promise<SyncJobPreviewResult | SyncJobDryRunResult> {
  const runtime = ctx.bootstrap.getCfApiRuntime();
  if (!runtime) throw new Error('O serviço Cloud Files ainda não está pronto.');
  const planRequest: SyncPlanRequest = {
    direction: request.direction,
    scope: request.scope,
    hydrate: request.hydrate,
  };
  return request.dryRun === true
    ? runtime.previewDriveSyncDryRun(planRequest)
    : runtime.previewDriveSync(planRequest);
}

export async function handleStartDriveSyncJob(
  ctx: IpcContext,
  request: { planId?: unknown; planRevision?: unknown },
): Promise<SyncJobStartResult> {
  const planId = typeof request?.planId === 'string' ? request.planId : '';
  const planRevision = request?.planRevision;
  if (!planId || planId.length > 128 || typeof planRevision !== 'number' || !Number.isSafeInteger(planRevision) || planRevision < 1) {
    throw new Error('Plano de sincronização inválido ou expirado. Gere uma nova prévia.');
  }
  const runtime = ctx.bootstrap.getCfApiRuntime();
  if (!runtime) throw new Error('O serviço Cloud Files ainda não está pronto.');
  return runtime.startDriveSyncJob(planId, Number(planRevision));
}

export async function handleGetDriveSyncJob(ctx: IpcContext, jobId: string): Promise<SyncJobSnapshot | null> {
  if (typeof jobId !== 'string' || !jobId || jobId.length > 128) throw new Error('Identificador de job inválido.');
  return ctx.bootstrap.getCfApiRuntime()?.getDriveSyncJob(jobId) ?? null;
}

export async function handleCancelDriveSyncJob(ctx: IpcContext, jobId: string): Promise<SyncJobSnapshot | null> {
  if (typeof jobId !== 'string' || !jobId || jobId.length > 128) throw new Error('Identificador de job inválido.');
  return ctx.bootstrap.getCfApiRuntime()?.cancelDriveSyncJob(jobId) ?? null;
}

export async function handleListarArquivos(ctx: IpcContext, dir?: string): Promise<{
  path: string;
  entries: Array<{ name: string; path: string; type: string; size: number; mtime: number | null; thumbnailVersion?: string; state?: string; cached?: boolean }>;
}> {
  const base = typeof dir === 'string' && dir.startsWith('/') ? dir : '/';
  const nodes = ctx.engine.index.list(base);
  const runtime = ctx.bootstrap.getCfApiRuntime();
  const entries = nodes.map((node) => {
    const aggregated = node.type === 'dir' ? runtime?.getFolderVisualState(node.path) ?? null : null;
    const visualState = node.type === 'dir'
      ? (aggregated === 'pinned-all' ? 'pinned' : aggregated === 'hydrated-any' ? 'hydrated' : aggregated ?? undefined)
      : runtime?.getFileVisualState(node.path) ?? undefined;
    return {
    name: node.path.split('/').filter(Boolean).pop() || '',
    path: node.path,
    type: node.type,
    size: typeof node.size === 'number' ? node.size : 0,
    mtime: typeof node.mtime === 'number' ? node.mtime : null,
    thumbnailVersion: node.type === 'file' ? thumbnailVersion({
      fileId: node.fileId,
      size: node.size,
      mtime: node.mtime,
      parts: node.parts,
    }) : undefined,
    state: visualState,
    cached: node.type === 'file' && (visualState === 'hydrated' || visualState === 'pinned') ? true : undefined,
    };
  });
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'pt-BR') : a.type === 'dir' ? -1 : 1));
  return { path: base, entries };
}

export async function handleCriarPastaDrive(ctx: IpcContext, relPath: unknown): Promise<{ path: string }> {
  if (typeof relPath !== 'string' || !relPath.startsWith('/') || relPath.includes('\\') || relPath.length > 240) {
    throw new Error('Caminho de pasta inválido.');
  }
  const normalized = relPath.replace(/\/+$/, '');
  const segments = normalized.split('/').filter(Boolean);
  const invalid = segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..' || segment.includes(':'));
  if (invalid) throw new Error('Nome de pasta inválido.');
  const node = ctx.engine.index.mkdir(normalized);
  const mount = ctx.engine._resolveMountedState();
  const base = mount?.mountPath || (mount?.letter ? `${mount.letter}:\\` : '');
  if (base) {
    const physicalPath = path.join(base, ...segments);
    try {
      fs.mkdirSync(physicalPath, { recursive: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
    }
  }
  return { path: node.path };
}

export async function handleAbrirDados(ctx: IpcContext): Promise<{ ok: boolean; error?: string }> {
  try {
    const dataDir = String(ctx.engine.state().dataDir ?? '');
    await shell.openPath(dataDir);
    return { ok: true };
  } catch (err: unknown) {
    ctx.engine.log('abrirDados: ' + String(err));
    return { ok: false, error: 'Não foi possível abrir a pasta de dados.' };
  }
}

function validateSyncRootOption(options: Record<string, unknown>): void {
  if (!options || !('syncRootPath' in options) || options.syncRootPath === undefined) return;
  const raw = options.syncRootPath;
  if (typeof raw !== 'string') {
    throw new Error('Pasta SyncRoot inválida: informe um caminho de pasta válido.');
  }
  if (raw.length > 0 && !isValidSyncRoot(raw)) {
    throw new Error('Pasta SyncRoot inválida: escolha uma pasta com pelo menos dois níveis abaixo da unidade e fora da pasta do aplicativo.');
  }
}

export async function handleSalvarOpcoes(
  ctx: IpcContext,
  o: Record<string, unknown>,
): Promise<Awaited<ReturnType<Engine['saveOptions']>> & { autoStartBloqueadoPeloWindows?: boolean }> {
  validateSyncRootOption(o);
  const result = await ctx.engine.saveOptions(o);
  if ('autoStart' in o && o.autoStart !== undefined) {
    if (typeof ctx.autoStart?.apply === 'function') {
      await ctx.autoStart.apply(!!o.autoStart);
    }
    const autoStartState = typeof ctx.autoStart?.getState === 'function' ? await ctx.autoStart.getState() : undefined;
    return {
      ...result,
      autoStartBloqueadoPeloWindows: autoStartState?.blockedByWindows === true,
    };
  }
  return result;
}
