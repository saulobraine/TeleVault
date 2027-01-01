'use strict';
// Main process IPC handlers: routes renderer invoke calls to Engine methods.

import { ipcMain, IpcMainInvokeEvent, dialog, shell, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../../engine';
import { DriveTargetOpener } from '../drive-target-opener';
import { AutoStartService } from '../auto-start-service';
import { ApplicationBootstrap } from '../application-bootstrap';
import { runCommand } from '../../mount/win-process';
import {
  handleFileContextAction,
  handleNvmeCacheClear,
} from './drive-actions';
import { handleUploadArquivos } from './upload-actions';
import {
  handleListLocalDrives,
  handlePickLocalFolder,
  handlePreviewLocalRoot,
  handleListLocalRoots,
  handleAddLocalRoot,
  handleUpdateLocalRootMode,
  handleSetLocalRootPaused,
  handleRemoveLocalRoot,
} from './local-sync-actions';
import {
  type IpcContext,
  handleWinMinimize,
  handleWinMaximize,
  handleWinClose,
  handleVerificarIntegridade,
  handleLimparHistoricoTransferencias,
  handlePausarTransferencia,
  handleRetomarTransferencia,
  handleCancelarTransferencia,
  handleRetentarParteTransferencia,
  handleExportarLogs,
  handleAuditoriaEventos,
  handleAuditoriaVerificar,
  handleAuditoriaExportar,
  handleCheckForUpdates,
  handleInstallUpdate,
  handleEscolherSyncRoot,
  handleListarArquivos,
  handleCriarPastaDrive,
  handleForceLocalCloudSync,
  handlePreviewDriveSync,
  handleStartDriveSyncJob,
  handleGetDriveSyncJob,
  handleCancelDriveSyncJob,
  handleOpenLegacyProfileFolder,
  handleFileThumbnail,
  handleAbrirDados,
  handleSalvarOpcoes,
} from './system-actions';

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

function err(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/** Fixed short UI copy for known error codes/names; anything else is generic. */
const UI_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  SyncPausedError: 'Sincronização pausada.',
  HeadlessSyncBlockedError: 'Operação bloqueada pela sincronização headless.',
  IndexCorruptedError: 'Índice corrompido. Restaure o backup para continuar.',
  INDEX_CORRUPTED: 'Índice corrompido. Restaure o backup para continuar.',
  ELOCKED: 'Recurso ocupado por outra operação. Tente novamente.',
  EINVAL: 'Dados inválidos para esta operação.',
  SyncJobBusyError: 'Sincronização ocupada no momento. Tente novamente.',
  IndexDecompressTooLargeError: 'Índice excede o limite de processamento.',
  ERR_INDEX_DECOMPRESS_TOO_LARGE: 'Índice excede o limite de processamento.',
  SyncPlanInputError: 'Dados inválidos para o plano de sincronização.',
};

const GENERIC_UI_ERROR = 'Erro na operação.';

/**
 * Sanitizes the UI copy of a thrown error. Raw messages routinely embed
 * absolute paths and internal detail that must never reach the renderer —
 * the full message is already preserved in the server log line below.
 * Catalog texts returned as { ok: false, error } never reach this function.
 */
export function uiErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48)
    : '';
  const name = error instanceof Error ? error.name : '';
  return UI_ERROR_MESSAGES[name] ?? UI_ERROR_MESSAGES[code] ?? GENERIC_UI_ERROR;
}

/** Fields whose values must never reach a log file. */
const thumbnailRequests = new Map<string, AbortController>();
const thumbnailCancelListener = (_event: Electron.IpcMainEvent, requestId: unknown): void => {
  if (typeof requestId !== 'string') return;
  thumbnailRequests.get(requestId)?.abort();
};

const REDACTED_FIELDS = new Set([
  'password', 'currentPassword', 'newPassword', 'exportPassword', 'payload',
  'apiHash', 'session', 'masterKey', 'webdavToken', 'token', 'hint', 'botTokens',
]);

const REDACTED_NAME_PARTS = ['password', 'senha', 'token'];

/** True when a field name is itself a secret carrier, matched case-insensitively by substring. */
function isRedactedField(key: string): boolean {
  if (REDACTED_FIELDS.has(key)) return true;
  const lowerKey = key.toLowerCase();
  return REDACTED_NAME_PARTS.some((part) => lowerKey.includes(part));
}

/** Masks secrets in logged IPC arguments; keys stay visible for debugging. */
export function redactArgs(args: unknown[]): string {
  if (!args.length) return '{}';
  const seen = new WeakSet<object>();
  const walk = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value as object)) return '[circular]';
    seen.add(value as object);
    if (Array.isArray(value)) return value.map(walk);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isRedactedField(k) ? '[redacted]' : walk(v);
    }
    return out;
  };
  try {
    return JSON.stringify(args.map(walk)).slice(0, 400);
  } catch {
    return '[unserializable]';
  }
}

/** Positional (non-object) secret arguments per channel, masked before logging. */
const POSITIONAL_REDACTED_ARGS: Record<string, number[]> = {
  entrar: [0],
  enviarCodigo: [0],
  senha: [0],
  vaultExportarChave: [0],
};

function maskPositionalArgs(channel: string, args: unknown[]): unknown[] {
  const indexes = POSITIONAL_REDACTED_ARGS[channel];
  if (!indexes) return args;
  return args.map((value, index) => (indexes.includes(index) ? '[redacted]' : value));
}

const QUIET_POLL_CHANNELS = new Set(['estado', 'getDriveSyncJob', 'logs']);

/** Registers a channel that always answers with the { ok, data } / { ok, error } envelope. */
export function registerEnveloped<T>(
  ipc: typeof ipcMain,
  channel: string,
  handler: (...args: never[]) => Promise<T>,
  log: (line: string) => void = () => undefined,
): void {
  const call = handler as (...args: unknown[]) => Promise<T>;
  // Drop the IpcMainInvokeEvent: registered handlers take only business arguments.
  ipc.handle(channel, async (_event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const startedAt = Date.now();
    const quiet = QUIET_POLL_CHANNELS.has(channel) && process.env.TELEVAULT_VERBOSE_IPC !== '1';
    if (!quiet) {
      log(`[IPC] → ${channel} ${redactArgs(maskPositionalArgs(channel, args))}`);
    }
    try {
      const value = await call(...args);
      if (!quiet) {
        log(`[IPC] ← ${channel} ok ${Date.now() - startedAt}ms`);
      }
      return toEnvelope(value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`[IPC] ← ${channel} erro ${Date.now() - startedAt}ms: ${message}`);
      return err(uiErrorMessage(error));
    }
  });
}

/** Handlers that already return `{ ok, ... }` keep their contract; anything else gets wrapped. */
function toEnvelope(value: unknown): { ok: boolean; data?: unknown; error?: string } {
  if (value && typeof value === 'object' && typeof (value as { ok?: unknown }).ok === 'boolean') {
    const { ok: success, error, ...rest } = value as { ok: boolean; error?: string; uploaded?: number; failed?: string[]; errors?: string[] } & Record<string, unknown>;
    // Logs2 A1: ok:false com agregado (uploadArquivos) propaga a causa-raiz
    // como error legível E mantém uploaded/failed/errors no envelope — o
    // renderer exibe a causa, nunca 'Operação falhou.' genérico.
    if (!success) {
      const errors = Array.isArray(rest.errors) ? rest.errors : undefined;
      const cause = error || (errors && errors.length > 0 ? errors[0] : undefined);
      const detailKeys = [
        'uploaded', 'failed', 'errors', 'processedCount', 'successCount', 'skippedCount',
        'failedCount', 'conflicts', 'directions', 'action', 'path', 'itemType',
        'deletedCount', 'retainedLocalCount', 'message', 'result',
      ];
      const data = Object.fromEntries(detailKeys
        .filter((key) => key in rest)
        .map((key) => [key, rest[key]]));
      return {
        ok: false,
        ...(cause ? { error: cause } : {}),
        data,
      };
    }
    return { ok: true, data: rest };
  }
  return ok(value);
}

export function setupIpcHandlers(
  ipc: typeof ipcMain,
  engine: Engine,
  driveOpener: DriveTargetOpener,
  autoStart: AutoStartService,
  bootstrap: ApplicationBootstrap,
  log: (line: string) => void = () => undefined,
): void {
  const ctx: IpcContext = { engine, driveOpener, autoStart, bootstrap };
  const register = (channel: string, handler: (...args: never[]) => Promise<unknown>) =>
    registerEnveloped(ipc, channel, handler, log);

  // State
  register('estado', async () => handleEstado(ctx));
  register('openGithubProfile', async () => {
    await shell.openExternal('https://github.com/saulobraine');
    return { opened: true };
  });
  register('openTelegramTwoStepHelp', async () => {
    await shell.openExternal('https://telegram.org/faq');
    return { opened: true };
  });

  // API credentials
  register('salvarApi', async (payload: { apiId: string; apiHash: string }) => handleSalvarApi(ctx, payload));

  // Vault
  register('vaultConfigurar', async (opts: { password: string; hint?: string }) => handleVaultConfigurar(ctx, opts));
  register('vaultDesbloquear', async (opts: { password: string; remember?: boolean }) => handleVaultDesbloquear(ctx, opts));
  register('vaultBloquear', async () => handleVaultBloquear(ctx));
  register('vaultTrocarSenha', async (opts: { currentPassword: string; newPassword: string; hint?: string }) => handleVaultTrocarSenha(ctx, opts));
  register('vaultExportarChave', async (exportPassword: string) => handleVaultExportarChave(ctx, exportPassword));
  register('vaultImportarChave', async (opts: { payload: string; password: string }) => handleVaultImportarChave(ctx, opts));

  // Auth
  register('enviarCodigo', async (phone: string) => handleEnviarCodigo(ctx, phone));
  register('entrar', async (code: string) => handleEntrar(ctx, code));
  register('senha', async (pw: string) => handleSenha(ctx, pw));
  register('qrIniciar', async () => handleQrIniciar(ctx));
  register('qrCancelar', async () => { await handleQrCancelar(ctx); return; });
  register('stopReconnect', async () => { await handlePararReconexao(ctx); return; });

  // Previews
  register('limparPrevias', async () => handleLimparPrevias(ctx));

  // Mount
  register('montar', async (letter?: string) => handleMontar(ctx, letter));
  register('desmontar', async () => handleDesmontar(ctx));
  register('instalarWinfsp', async () => handleInstalarWinfsp(ctx));
  register('abrirUnidade', async () => handleAbrirUnidade(ctx));
  register('openDriveFile', async (relPath: string) => handleOpenDriveFile(ctx, relPath));
  register('openDriveFolder', async (relPath: string) => handleOpenDriveFolder(ctx, relPath));
  register('letras', async () => handleLetras(ctx));
  register('listarArquivos', async (dir?: string) => handleListarArquivos(ctx, dir));
  register('criarPastaDrive', async (relPath: string) => handleCriarPastaDrive(ctx, relPath));
  register('forceLocalCloudSync', async () => handleForceLocalCloudSync(ctx));
  register('previewDriveSync', async (request: import('../../cfapi/sync-planner').SyncPlanRequest & { dryRun?: boolean }) => handlePreviewDriveSync(ctx, request));
  register('startDriveSyncJob', async (request: { planId?: unknown; planRevision?: unknown }) => handleStartDriveSyncJob(ctx, request));
  register('getDriveSyncJob', async (jobId: string) => handleGetDriveSyncJob(ctx, jobId));
  register('cancelDriveSyncJob', async (jobId: string) => handleCancelDriveSyncJob(ctx, jobId));
  register('openLegacyProfileFolder', async () => handleOpenLegacyProfileFolder(ctx));
  if (typeof ipc.on === 'function') {
    ipc.removeListener?.('cancelFileThumbnail', thumbnailCancelListener);
    ipc.on('cancelFileThumbnail', thumbnailCancelListener);
  }
  register('getFileThumbnail', async (rawPath: string, requestId: string) => {
    const startedAt = Date.now();
    log('[IPC] → getFileThumbnail [path redacted]');
    if (typeof requestId !== 'string' || requestId.length > 128) {
      log(`[IPC] ← getFileThumbnail erro ${Date.now() - startedAt}ms: invalid request id`);
      return err('Thumbnail request id inválido.');
    }
    const controller = new AbortController();
    thumbnailRequests.set(requestId, controller);
    try {
      const result = await handleFileThumbnail(ctx, rawPath, controller.signal);
      log(`[IPC] ← getFileThumbnail ${result.found ? 'ok' : 'fallback'} ${Date.now() - startedAt}ms`);
      return toEnvelope(result);
    } catch (error) {
      // Error messages from filesystem providers can contain absolute user paths.
      log(`[IPC] ← getFileThumbnail erro ${Date.now() - startedAt}ms: ${error instanceof Error ? error.name : 'Error'}`);
      return err('Não foi possível carregar a miniatura.');
    } finally {
      if (thumbnailRequests.get(requestId) === controller) thumbnailRequests.delete(requestId);
    }
  });

  // Backup
  register('backup', async () => handleBackup(ctx));

  // Sync
  register('conversas', async () => handleConversas(ctx));
  register('salvarSync', async (opts: Record<string, unknown>) => handleSalvarSync(ctx, opts));
  register('sincronizar', async () => handleSincronizar(ctx));
  register('sincronizarFaltantes', async () => handleSincronizarFaltantes(ctx));
  register('verificarFaltantesSync', async (opts?: Record<string, unknown>) => handleVerificarFaltantesSync(ctx, opts));
  register('buscarMudancas', async () => handleBuscarMudancas(ctx));
  register('reativarPasta', async (chave: string) => handleReativarPasta(ctx, chave));
  register('pausarPasta', async (chave: string) => handlePausarPasta(ctx, chave));
  register('definirPausaGlobal', async (pausado: boolean) => handleDefinirPausaGlobal(ctx, pausado));
  register('criarCanalPasta', async (nome: string) => handleCriarCanalPasta(ctx, nome));

  // App lifecycle
  register('sair', async () => handleSair(ctx));
  register('abrirDados', async () => handleAbrirDados(ctx));

  // Options
  register('opcoes', async () => handleOpcoes(ctx));
  register('salvarOpcoes', async (o: Record<string, unknown>) => handleSalvarOpcoes(ctx, o));

  // Window controls
  register('winMinimize', async () => handleWinMinimize(ctx));
  register('winMaximize', async () => handleWinMaximize(ctx));
  register('winClose', async () => handleWinClose(ctx));

  // Integrity
  register('verificarIntegridade', async (opts?: { verificarRemoto?: boolean }) => handleVerificarIntegridade(ctx, opts));

  // Transfer history
  register('limparHistoricoTransferencias', async () => handleLimparHistoricoTransferencias(ctx));

  // Transfer controls (handled by WebDAV server via Engine)
  register('pausarTransferencia', async (id: string) => handlePausarTransferencia(ctx, id));
  register('retomarTransferencia', async (id: string) => handleRetomarTransferencia(ctx, id));
  register('cancelarTransferencia', async (id: string) => handleCancelarTransferencia(ctx, id));
  register('retentarParteTransferencia', async (id: string, partIndex: number) => handleRetentarParteTransferencia(ctx, id, partIndex));

  // Logs
  register('exportarLogs', async () => handleExportarLogs(ctx));

  // Audit
  register('auditoriaEventos', async (opts?: Record<string, unknown>) => handleAuditoriaEventos(ctx, opts));
  register('auditoriaVerificar', async (id: string) => handleAuditoriaVerificar(ctx, id));
  register('auditoriaExportar', async (opts?: Record<string, unknown>) => handleAuditoriaExportar(ctx, opts));

  // Updates
  register('checkForUpdates', async () => handleCheckForUpdates());
  register('installUpdate', async () => handleInstallUpdate());

  // SyncRoot folder picker (native CfApi mode)
  register('escolherSyncRoot', async () => handleEscolherSyncRoot(ctx));

  // Drive context menu & NVMe cache
  register('nvmeCacheClear', async () => handleNvmeCacheClear(ctx));
  register('fileContextAction', async (payload: { action?: unknown; path?: unknown }) =>
    handleFileContextAction(ctx, payload));
  register('uploadArquivos', async (items: unknown) =>
    handleUploadArquivos({ engine: ctx.engine }, items));

  // Local folder / drive sync
  register('listLocalDrives', async () => handleListLocalDrives());
  register('pickLocalFolder', async () => handlePickLocalFolder(ctx));
  register('previewLocalRoot', async (input: unknown) => handlePreviewLocalRoot(ctx, input));
  register('listLocalRoots', async () => handleListLocalRoots(ctx));
  register('addLocalRoot', async (input: unknown) => handleAddLocalRoot(ctx, input));
  register('updateLocalRootMode', async (input: unknown) => handleUpdateLocalRootMode(ctx, input));
  register('setLocalRootPaused', async (input: unknown) => handleSetLocalRootPaused(ctx, input));
  register('removeLocalRoot', async (input: unknown) => handleRemoveLocalRoot(ctx, input));
}

async function handleEstado(ctx: IpcContext): Promise<ReturnType<Engine['state']>> {
  return ctx.engine.state();
}

async function handleSalvarApi(ctx: IpcContext, payload: { apiId: string; apiHash: string }): Promise<{ apiId: string }> {
  return ctx.engine.setApiCredentials(payload.apiId, payload.apiHash);
}

async function handleVaultConfigurar(ctx: IpcContext, opts: { password: string; hint?: string }): Promise<ReturnType<Engine['vaultConfigurar']>> {
  return ctx.engine.vaultConfigurar(opts);
}

async function handleVaultDesbloquear(ctx: IpcContext, opts: { password: string; remember?: boolean }): Promise<ReturnType<Engine['vaultDesbloquear']>> {
  return ctx.engine.vaultDesbloquear(opts);
}

async function handleVaultBloquear(ctx: IpcContext): Promise<ReturnType<Engine['vaultBloquear']>> {
  return ctx.engine.vaultBloquear();
}

async function handleVaultTrocarSenha(ctx: IpcContext, opts: { currentPassword: string; newPassword: string; hint?: string }): Promise<ReturnType<Engine['vaultTrocarSenha']>> {
  return ctx.engine.vaultTrocarSenha(opts);
}

async function handleVaultExportarChave(ctx: IpcContext, exportPassword: string): Promise<ReturnType<Engine['vaultExportarPayload']>> {
  return ctx.engine.vaultExportarPayload(exportPassword);
}

async function handleVaultImportarChave(ctx: IpcContext, opts: { payload: string; password: string }): Promise<ReturnType<Engine['vaultImportarPayload']>> {
  return ctx.engine.vaultImportarPayload({ rawText: opts.payload, exportPassword: opts.password });
}

async function handleEnviarCodigo(ctx: IpcContext, phone: string): Promise<ReturnType<Engine['sendCode']>> {
  return ctx.engine.sendCode(phone);
}

async function handleEntrar(ctx: IpcContext, code: string): Promise<ReturnType<Engine['signIn']>> {
  return ctx.engine.signIn(code);
}

async function handleSenha(ctx: IpcContext, pw: string): Promise<ReturnType<Engine['checkPassword']>> {
  return ctx.engine.checkPassword(pw);
}

async function handleQrIniciar(ctx: IpcContext): Promise<ReturnType<Engine['startQr']>> {
  return ctx.engine.startQr();
}

async function handleQrCancelar(ctx: IpcContext): Promise<void> {
  ctx.engine.cancelQr();
}

async function handlePararReconexao(ctx: IpcContext): Promise<void> {
  ctx.engine.pararReconexao();
}

async function handleLimparPrevias(ctx: IpcContext): Promise<ReturnType<Engine['limparPrevias']>> {
  return ctx.engine.limparPrevias();
}

async function handleMontar(ctx: IpcContext, letter?: string): Promise<ReturnType<Engine['mount']>> {
  return ctx.engine.mount(letter);
}

async function handleDesmontar(ctx: IpcContext): Promise<ReturnType<Engine['unmount']>> {
  return ctx.engine.unmount();
}

async function handleInstalarWinfsp(ctx: IpcContext): Promise<{ ok: boolean; error?: string }> {
  const msiPath = resolveBundledAsset('winfsp.msi');
  if (!msiPath) {
    // Only fall back to the site when the bundle is missing the installer.
    try {
      await shell.openExternal('https://winfsp.dev/rel/');
      return { ok: true };
    } catch (err: unknown) {
      ctx.engine.log('instalarWinfsp fallback: ' + String(err));
      return { ok: false, error: 'Não foi possível abrir a página do WinFsp.' };
    }
  }
  try {
    const res = await runCommand('msiexec', ['/i', msiPath, '/qb', '/norestart']);
    if (!res.ok) ctx.engine.log('instalarWinfsp msiexec: ' + res.out);
    return res.ok ? { ok: true } : { ok: false, error: 'msiexec falhou.' };
  } catch (err: unknown) {
    ctx.engine.log('instalarWinfsp: ' + String(err));
    return { ok: false, error: 'Não foi possível instalar o WinFsp.' };
  }
}

/** Locate a bundled extraResource (`<resources>/vendor/<name>`) or the dev copy. */
function resolveBundledAsset(name: string): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'vendor', name) : null,
    path.join(__dirname, '..', '..', 'vendor', name),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function handleAbrirUnidade(ctx: IpcContext): Promise<ReturnType<DriveTargetOpener['openMountPoint']>> {
  return ctx.driveOpener.openMountPoint();
}

async function handleOpenDriveFile(ctx: IpcContext, relPath: string): Promise<ReturnType<DriveTargetOpener['openDriveFile']>> {
  return ctx.driveOpener.openDriveFile(relPath);
}

async function handleOpenDriveFolder(ctx: IpcContext, relPath: string): Promise<ReturnType<DriveTargetOpener['openDriveFolder']>> {
  return ctx.driveOpener.openDriveFolder(relPath);
}

async function handleLetras(ctx: IpcContext): Promise<ReturnType<Engine['refreshLetters']>> {
  return ctx.engine.refreshLetters();
}

async function handleBackup(ctx: IpcContext): Promise<ReturnType<Engine['backupNow']>> {
  return ctx.engine.backupNow();
}

async function handleConversas(ctx: IpcContext): Promise<ReturnType<Engine['listarConversas']>> {
  return ctx.engine.listarConversas();
}

async function handleSalvarSync(ctx: IpcContext, opts: Record<string, unknown>): Promise<ReturnType<Engine['salvarSync']>> {
  return ctx.engine.salvarSync(opts);
}

async function handleSincronizar(ctx: IpcContext): Promise<ReturnType<Engine['sincronizar']>> {
  return ctx.engine.sincronizar();
}

async function handleSincronizarFaltantes(ctx: IpcContext): Promise<ReturnType<Engine['sincronizarFaltantes']>> {
  return ctx.engine.sincronizarFaltantes();
}

async function handleVerificarFaltantesSync(ctx: IpcContext, opts?: Record<string, unknown>): Promise<ReturnType<Engine['verificarFaltantesSync']>> {
  return ctx.engine.verificarFaltantesSync(opts);
}

async function handleBuscarMudancas(ctx: IpcContext): Promise<ReturnType<Engine['buscarMudancas']>> {
  return ctx.engine.buscarMudancas();
}

async function handleReativarPasta(ctx: IpcContext, chave: string): Promise<ReturnType<Engine['reativarPasta']>> {
  return ctx.engine.reativarPasta(chave);
}

async function handlePausarPasta(ctx: IpcContext, chave: string): Promise<ReturnType<Engine['pausarPasta']>> {
  return ctx.engine.pausarPasta(chave);
}

async function handleDefinirPausaGlobal(ctx: IpcContext, pausado: boolean): Promise<ReturnType<Engine['definirPausaGlobal']>> {
  return ctx.engine.definirPausaGlobal(pausado);
}

async function handleCriarCanalPasta(ctx: IpcContext, nome: string): Promise<ReturnType<Engine['criarCanalPasta']>> {
  return ctx.engine.criarCanalPasta(nome);
}

async function handleSair(ctx: IpcContext): Promise<ReturnType<Engine['logout']>> {
  const result = await ctx.engine.logout();
  return result;
}

export async function handleOpcoes(
  ctx: IpcContext,
): Promise<Awaited<ReturnType<Engine['opcoes']>> & { autoStartBloqueadoPeloWindows: boolean }> {
  const options = await ctx.engine.opcoes();
  const autoStartState = typeof ctx.autoStart?.getState === 'function' ? await ctx.autoStart.getState() : undefined;
  return {
    ...options,
    autoStartBloqueadoPeloWindows: autoStartState?.blockedByWindows === true,
  };
}
