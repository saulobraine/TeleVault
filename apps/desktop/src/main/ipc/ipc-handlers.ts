'use strict';
// Main process IPC handlers: routes renderer invoke calls to Engine methods.

import { ipcMain, IpcMainInvokeEvent, dialog, shell, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../../engine';
import { DriveTargetOpener } from '../drive-target-opener';
import { AutoStartService } from '../auto-start-service';
import { ApplicationBootstrap } from '../application-bootstrap';

interface IpcContext {
  engine: Engine;
  driveOpener: DriveTargetOpener;
  autoStart: AutoStartService;
  bootstrap: ApplicationBootstrap;
}

export function setupIpcHandlers(
  ipc: typeof ipcMain,
  engine: Engine,
  driveOpener: DriveTargetOpener,
  autoStart: AutoStartService,
  bootstrap: ApplicationBootstrap
): void {
  const ctx: IpcContext = { engine, driveOpener, autoStart, bootstrap };

  // State
  ipc.handle('estado', () => handleEstado(ctx));

  // API credentials
  ipc.handle('salvarApi', (_evt, apiId: string, apiHash: string) => handleSalvarApi(ctx, apiId, apiHash));

  // Vault
  ipc.handle('vaultConfigurar', (_evt, opts: { password: string; hint?: string }) => handleVaultConfigurar(ctx, opts));
  ipc.handle('vaultDesbloquear', (_evt, opts: { password: string; remember?: boolean }) => handleVaultDesbloquear(ctx, opts));
  ipc.handle('vaultBloquear', () => handleVaultBloquear(ctx));
  ipc.handle('vaultTrocarSenha', (_evt, opts: { currentPassword: string; newPassword: string; hint?: string }) => handleVaultTrocarSenha(ctx, opts));
  ipc.handle('vaultExportarChave', (_evt, exportPassword: string) => handleVaultExportarChave(ctx, exportPassword));
  ipc.handle('vaultImportarChave', (_evt, opts: { payload: string; password: string }) => handleVaultImportarChave(ctx, opts));

  // Auth
  ipc.handle('enviarCodigo', (_evt, phone: string) => handleEnviarCodigo(ctx, phone));
  ipc.handle('entrar', (_evt, code: string) => handleEntrar(ctx, code));
  ipc.handle('senha', (_evt, pw: string) => handleSenha(ctx, pw));
  ipc.handle('qrIniciar', () => handleQrIniciar(ctx));
  ipc.handle('qrCancelar', () => handleQrCancelar(ctx));
  ipc.handle('pararReconexao', () => handlePararReconexao(ctx));

  // Previews
  ipc.handle('limparPrevias', () => handleLimparPrevias(ctx));

  // Mount
  ipc.handle('montar', (_evt, letter?: string) => handleMontar(ctx, letter));
  ipc.handle('desmontar', () => handleDesmontar(ctx));
  ipc.handle('instalarWinfsp', () => handleInstalarWinfsp(ctx));
  ipc.handle('abrirUnidade', () => handleAbrirUnidade(ctx));
  ipc.handle('openDriveFile', (_evt, relPath: string) => handleOpenDriveFile(ctx, relPath));
  ipc.handle('openDriveFolder', (_evt, relPath: string) => handleOpenDriveFolder(ctx, relPath));
  ipc.handle('letras', () => handleLetras(ctx));

  // Backup
  ipc.handle('backup', () => handleBackup(ctx));

  // Sync
  ipc.handle('conversas', () => handleConversas(ctx));
  ipc.handle('salvarSync', (_evt, opts: Record<string, unknown>) => handleSalvarSync(ctx, opts));
  ipc.handle('sincronizar', () => handleSincronizar(ctx));
  ipc.handle('verificarFaltantesSync', (_evt, opts?: Record<string, unknown>) => handleVerificarFaltantesSync(ctx, opts));
  ipc.handle('buscarMudancas', () => handleBuscarMudancas(ctx));
  ipc.handle('reativarPasta', (_evt, chave: string) => handleReativarPasta(ctx, chave));
  ipc.handle('criarCanalPasta', (_evt, nome: string) => handleCriarCanalPasta(ctx, nome));

  // App lifecycle
  ipc.handle('sair', () => handleSair(ctx));
  ipc.handle('abrirDados', () => handleAbrirDados(ctx));

  // Options
  ipc.handle('opcoes', () => handleOpcoes(ctx));
  ipc.handle('salvarOpcoes', (_evt, o: Record<string, unknown>) => handleSalvarOpcoes(ctx, o));

  // Window controls
  ipc.handle('winMinimize', (_evt) => handleWinMinimize(ctx));
  ipc.handle('winMaximize', (_evt) => handleWinMaximize(ctx));
  ipc.handle('winClose', (_evt) => handleWinClose(ctx));

  // Integrity
  ipc.handle('verificarIntegridade', (_evt, opts?: { verificarRemoto?: boolean }) => handleVerificarIntegridade(ctx, opts));

  // Transfer history
  ipc.handle('limparHistoricoTransferencias', () => handleLimparHistoricoTransferencias(ctx));

  // Transfer controls (handled by WebDAV server via Engine)
  ipc.handle('pausarTransferencia', (_evt, id: string) => handlePausarTransferencia(ctx, id));
  ipc.handle('retomarTransferencia', (_evt, id: string) => handleRetomarTransferencia(ctx, id));
  ipc.handle('cancelarTransferencia', (_evt, id: string) => handleCancelarTransferencia(ctx, id));

  // Logs
  ipc.handle('exportarLogs', () => handleExportarLogs(ctx));

  // Audit
  ipc.handle('auditoriaEventos', (_evt, opts?: Record<string, unknown>) => handleAuditoriaEventos(ctx, opts));
  ipc.handle('auditoriaVerificar', (_evt, id: string) => handleAuditoriaVerificar(ctx, id));
  ipc.handle('auditoriaExportar', (_evt, opts?: Record<string, unknown>) => handleAuditoriaExportar(ctx, opts));

  // Updates
  ipc.handle('checkForUpdates', () => handleCheckForUpdates(ctx));
  ipc.handle('installUpdate', () => handleInstallUpdate(ctx));

  // Auto-start
  ipc.handle('autoStartState', () => handleAutoStartState(ctx));
  ipc.handle('autoStartApply', (_evt, enabled: boolean) => handleAutoStartApply(ctx, enabled));
}

async function handleEstado(ctx: IpcContext): Promise<ReturnType<Engine['state']>> {
  return ctx.engine.state();
}

async function handleSalvarApi(ctx: IpcContext, apiId: string, apiHash: string): Promise<{ apiId: string }> {
  return ctx.engine.setApiCredentials(apiId, apiHash);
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
  try {
    await shell.openExternal('https://winfsp.dev/rel/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: String(err) };
  }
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

async function handleSalvarOpcoes(ctx: IpcContext, o: Record<string, unknown>): Promise<ReturnType<Engine['saveOptions']>> {
  return ctx.engine.saveOptions(o);
}

async function handleWinMinimize(ctx: IpcContext): Promise<{ ok: boolean }> {
  ctx.bootstrap._mainWindow?.minimize();
  return { ok: true };
}

async function handleWinMaximize(ctx: IpcContext): Promise<{ ok: boolean }> {
  const win = ctx.bootstrap._mainWindow;
  if (win) {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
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

async function handleAutoStartState(ctx: IpcContext): Promise<ReturnType<AutoStartService['getState']>> {
  return ctx.autoStart.getState();
}

async function handleAutoStartApply(ctx: IpcContext, enabled: boolean): Promise<ReturnType<AutoStartService['apply']>> {
  return ctx.autoStart.apply(enabled);
}