'use strict';
// Main process IPC handlers: routes renderer invoke calls to Engine methods.

import { ipcMain, IpcMainInvokeEvent, dialog, shell, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../../engine';
import { DriveTargetOpener } from '../drive-target-opener';
import { AutoStartService } from '../auto-start-service';
import { ApplicationBootstrap, isValidSyncRoot } from '../application-bootstrap';
import { runCommand } from '../../mount/win-process';
import {
  handleFileContextAction,
  handleNvmeCacheClear,
  handleNvmeCacheStats,
} from './drive-actions';
import { handleUploadArquivos } from './upload-actions';

interface IpcContext {
  engine: Engine;
  driveOpener: DriveTargetOpener;
  autoStart: AutoStartService;
  bootstrap: ApplicationBootstrap;
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

function err(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/** Fields whose values must never reach a log file. */
const REDACTED_FIELDS = new Set([
  'password', 'currentPassword', 'newPassword', 'exportPassword', 'payload',
  'apiHash', 'session', 'masterKey', 'webdavToken', 'token', 'hint',
]);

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
      out[k] = REDACTED_FIELDS.has(k) ? '[redacted]' : walk(v);
    }
    return out;
  };
  try {
    return JSON.stringify(args.map(walk)).slice(0, 400);
  } catch {
    return '[unserializable]';
  }
}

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
    log(`[IPC] → ${channel} ${redactArgs(args)}`);
    try {
      const value = await call(...args);
      log(`[IPC] ← ${channel} ok ${Date.now() - startedAt}ms`);
      return toEnvelope(value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`[IPC] ← ${channel} erro ${Date.now() - startedAt}ms: ${message}`);
      return err(message);
    }
  });
}

/** Handlers that already return `{ ok, ... }` keep their contract; anything else gets wrapped. */
function toEnvelope(value: unknown): { ok: boolean; data?: unknown; error?: string } {
  if (value && typeof value === 'object' && typeof (value as { ok?: unknown }).ok === 'boolean') {
    const { ok: success, error, ...rest } = value as { ok: boolean; error?: string } & Record<string, unknown>;
    if (!success) return error ? { ok: false, error } : { ok: false };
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
  register('pararReconexao', async () => { await handlePararReconexao(ctx); return; });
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

  // Backup
  register('backup', async () => handleBackup(ctx));

  // Sync
  register('conversas', async () => handleConversas(ctx));
  register('salvarSync', async (opts: Record<string, unknown>) => handleSalvarSync(ctx, opts));
  register('sincronizar', async () => handleSincronizar(ctx));
  register('verificarFaltantesSync', async (opts?: Record<string, unknown>) => handleVerificarFaltantesSync(ctx, opts));
  register('buscarMudancas', async () => handleBuscarMudancas(ctx));
  register('reativarPasta', async (chave: string) => handleReativarPasta(ctx, chave));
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

  // Logs
  register('exportarLogs', async () => handleExportarLogs(ctx));

  // Audit
  register('auditoriaEventos', async (opts?: Record<string, unknown>) => handleAuditoriaEventos(ctx, opts));
  register('auditoriaVerificar', async (id: string) => handleAuditoriaVerificar(ctx, id));
  register('auditoriaExportar', async (opts?: Record<string, unknown>) => handleAuditoriaExportar(ctx, opts));

  // Updates
  register('checkForUpdates', async () => handleCheckForUpdates(ctx));
  register('installUpdate', async () => handleInstallUpdate(ctx));

  // SyncRoot folder picker (native CfApi mode)
  register('escolherSyncRoot', async () => handleEscolherSyncRoot(ctx));

  // Auto-start
  register('autoStartState', async () => handleAutoStartState(ctx));
  register('autoStartApply', async (enabled: boolean) => handleAutoStartApply(ctx, enabled));

  // Drive context menu & NVMe cache
  register('nvmeCacheStats', async () => handleNvmeCacheStats(ctx));
  register('nvmeCacheClear', async () => handleNvmeCacheClear(ctx));
  register('fileContextAction', async (payload: { action?: unknown; path?: unknown }) =>
    handleFileContextAction(ctx, payload));
  register('uploadArquivos', async (items: unknown) =>
    handleUploadArquivos({ engine: ctx.engine }, items));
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
      return { ok: false, error: String(err) };
    }
  }
  try {
    const res = await runCommand('msiexec', ['/i', msiPath, '/qb', '/norestart']);
    return res.ok ? { ok: true } : { ok: false, error: res.out.trim() || 'msiexec falhou.' };
  } catch (err: unknown) {
    return { ok: false, error: String(err) };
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

/** Lists one directory of the drive index for the file browser. */
async function handleListarArquivos(ctx: IpcContext, dir?: string): Promise<{
  path: string;
  entries: Array<{ name: string; path: string; type: string; size: number; mtime: number | null }>;
}> {
  const base = typeof dir === 'string' && dir.startsWith('/') ? dir : '/';
  const nodes = ctx.engine.index.list(base);
  const entries = nodes.map((node) => ({
    name: node.path.split('/').filter(Boolean).pop() || '',
    path: node.path,
    type: node.type,
    size: typeof node.size === 'number' ? node.size : 0,
    mtime: typeof node.mtime === 'number' ? node.mtime : null,
  }));
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'pt-BR') : a.type === 'dir' ? -1 : 1));
  return { path: base, entries };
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

async function handleVerificarFaltantesSync(ctx: IpcContext, opts?: Record<string, unknown>): Promise<ReturnType<Engine['verificarFaltantesSync']>> {
  return ctx.engine.verificarFaltantesSync(opts);
}

async function handleBuscarMudancas(ctx: IpcContext): Promise<ReturnType<Engine['buscarMudancas']>> {
  return ctx.engine.buscarMudancas();
}

async function handleReativarPasta(ctx: IpcContext, chave: string): Promise<ReturnType<Engine['reativarPasta']>> {
  return ctx.engine.reativarPasta(chave);
}

async function handleCriarCanalPasta(ctx: IpcContext, nome: string): Promise<ReturnType<Engine['criarCanalPasta']>> {
  return ctx.engine.criarCanalPasta(nome);
}

async function handleSair(ctx: IpcContext): Promise<ReturnType<Engine['logout']>> {
  const result = await ctx.engine.logout();
  return result;
}

async function handleAbrirDados(ctx: IpcContext): Promise<{ ok: boolean; error?: string }> {
  try {
    const dataDir = String(ctx.engine.state().dataDir ?? '');
    await shell.openPath(dataDir);
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: String(err) };
  }
}

async function handleOpcoes(ctx: IpcContext): Promise<ReturnType<Engine['opcoes']>> {
  return ctx.engine.opcoes();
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

async function handleSalvarOpcoes(ctx: IpcContext, o: Record<string, unknown>): Promise<ReturnType<Engine['saveOptions']>> {
  validateSyncRootOption(o);
  return ctx.engine.saveOptions(o);
}

async function handleWinMinimize(ctx: IpcContext): Promise<{ ok: boolean }> {
  ctx.bootstrap._mainWindow?.minimize();
  return { ok: true };
}

async function handleWinMaximize(ctx: IpcContext): Promise<{ ok: boolean }> {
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

async function handleWinClose(ctx: IpcContext): Promise<{ ok: boolean }> {
  ctx.bootstrap._mainWindow?.close();
  return { ok: true };
}

async function handleVerificarIntegridade(ctx: IpcContext, opts?: { verificarRemoto?: boolean }): Promise<ReturnType<Engine['verificarIntegridade']>> {
  return ctx.engine.verificarIntegridade(opts);
}

async function handleLimparHistoricoTransferencias(ctx: IpcContext): Promise<ReturnType<Engine['limparHistoricoTransferencias']>> {
  return ctx.engine.limparHistoricoTransferencias();
}

async function handlePausarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.pauseTransfer === 'function') {
    return { ok: server.pauseTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta pausa.' };
}

async function handleRetomarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.resumeTransfer === 'function') {
    return { ok: server.resumeTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta retomada.' };
}

async function handleCancelarTransferencia(ctx: IpcContext, id: string): Promise<{ ok: boolean; error?: string }> {
  const server = ctx.engine.server;
  if (server && typeof server.cancelTransfer === 'function') {
    return { ok: server.cancelTransfer(id) };
  }
  return { ok: false, error: 'Servidor não disponível ou não suporta cancelamento.' };
}

async function handleExportarLogs(ctx: IpcContext): Promise<{ ok: boolean; path?: string; error?: string }> {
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
    return { ok: false, error: String(err) };
  }
}

async function handleAuditoriaEventos(ctx: IpcContext, opts?: Record<string, unknown>): Promise<ReturnType<Engine['auditoriaEventos']>> {
  return ctx.engine.auditoriaEventos(opts);
}

async function handleAuditoriaVerificar(ctx: IpcContext, id: string): Promise<ReturnType<Engine['auditoriaVerificar']>> {
  return ctx.engine.auditoriaVerificar(id);
}

async function handleAuditoriaExportar(ctx: IpcContext, opts?: Record<string, unknown>): Promise<{ ok: boolean; path?: string; error?: string }> {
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
    return { ok: false, error: String(err) };
  }
}

async function handleCheckForUpdates(ctx: IpcContext): Promise<{ state: string; version: string | null; error: string | null }> {
  const { checkForUpdates } = await import('../../updater');
  return checkForUpdates();
}

async function handleInstallUpdate(ctx: IpcContext): Promise<{ ok: boolean }> {
  const { installUpdate } = await import('../../updater');
  installUpdate();
  return { ok: true };
}

async function handleEscolherSyncRoot(ctx: IpcContext): Promise<{ cancelled: boolean; path?: string }> {
  const current = String(ctx.engine.config.syncRootPath || '');
  const res = await dialog.showOpenDialog(ctx.bootstrap._mainWindow!, {
    title: 'Escolher pasta sincronizada do TeleVault',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: current || app.getPath('home'),
  });
  if (res.canceled || !res.filePaths.length) return { cancelled: true };
  return { cancelled: false, path: res.filePaths[0] };
}

async function handleAutoStartState(ctx: IpcContext): Promise<ReturnType<AutoStartService['getState']>> {  return ctx.autoStart.getState();
}

async function handleAutoStartApply(ctx: IpcContext, enabled: boolean): Promise<ReturnType<AutoStartService['apply']>> {
  return ctx.autoStart.apply(enabled);
}
