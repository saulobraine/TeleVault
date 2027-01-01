'use strict';

import { contextBridge, ipcRenderer, webUtils, type ContextBridge, type IpcRenderer } from 'electron';

const INVOKE_CHANNELS = Object.freeze([
  'estado',
  'salvarApi',
  'vaultConfigurar',
  'vaultDesbloquear',
  'vaultBloquear',
  'vaultTrocarSenha',
  'vaultExportarChave',
  'vaultImportarChave',
  'enviarCodigo',
  'entrar',
  'senha',
  'qrIniciar',
  'qrCancelar',
  'stopReconnect',
  'escolherSyncRoot',
  'limparPrevias',
  'montar',
  'desmontar',
  'instalarWinfsp',
  'abrirUnidade',
  'openDriveFile',
  'openDriveFolder',
  'letras',
  'listarArquivos',
  'criarPastaDrive',
  'forceLocalCloudSync',
  'previewDriveSync',
  'startDriveSyncJob',
  'getDriveSyncJob',
  'cancelDriveSyncJob',
  'openLegacyProfileFolder',
  'getFileThumbnail',
  'backup',
  'conversas',
  'salvarSync',
  'sincronizar',
  'sincronizarFaltantes',
  'verificarFaltantesSync',
  'buscarMudancas',
  'reativarPasta',
  'pausarPasta',
  'definirPausaGlobal',
  'sair',
  'abrirDados',
  'opcoes',
  'salvarOpcoes',
  'winMinimize',
  'winMaximize',
  'winClose',
  'verificarIntegridade',
  'criarCanalPasta',
  'limparHistoricoTransferencias',
  'pausarTransferencia',
  'retomarTransferencia',
  'cancelarTransferencia',
  'retentarParteTransferencia',
  'exportarLogs',
  'auditoriaEventos',
  'auditoriaVerificar',
  'auditoriaExportar',
  'checkForUpdates',
  'installUpdate',
  'nvmeCacheClear',
  'fileContextAction',
  'openGithubProfile',
  'openTelegramTwoStepHelp',
  'uploadArquivos',
  'listLocalDrives',
  'pickLocalFolder',
  'previewLocalRoot',
  'listLocalRoots',
  'addLocalRoot',
  'updateLocalRootMode',
  'setLocalRootPaused',
  'removeLocalRoot',
]);

const EVENT_BINDINGS = Object.freeze({
  aoErro: 'erro',
  aoIntegridade: 'integridade',
  aoMudarEstado: 'estado',
  aoAvisoPerfilAntigo: 'legacy-profile-warning',
  aoAbrirArquivoNoTeleVault: 'navigate-to-drive-path',
});

/** Callback handed to the renderer for each pushed event. */
type EventCallback = (payload: unknown) => void;

/**
 * Exposes a safe, sandboxed IPC bridge to the renderer process.
 */
class PreloadBridge {
  private _contextBridge: ContextBridge;
  private _ipcRenderer: IpcRenderer;

  constructor(bridge: ContextBridge, renderer: IpcRenderer) {
    this._contextBridge = bridge;
    this._ipcRenderer = renderer;
  }

  createInvoker(channel: string): (...args: unknown[]) => Promise<unknown> {
    return (...args: unknown[]) => this._ipcRenderer.invoke(channel, ...args);
  }

  createListener(channel: string): (callback: EventCallback) => void {
    return (callback: EventCallback) => this._ipcRenderer.on(channel, (_event, payload) => callback(payload));
  }

  buildApi(): Record<string, unknown> {
    const api: Record<string, unknown> = {};
    api.rendererStartupReady = (): void => this._ipcRenderer.send('renderer-startup-ready');
    api.cancelFileThumbnail = (requestId: string): void => this._ipcRenderer.send('cancelFileThumbnail', requestId);
    for (const channel of INVOKE_CHANNELS) {
      api[channel] = this.createInvoker(channel);
    }
    for (const [methodName, channel] of Object.entries(EVENT_BINDINGS)) {
      api[methodName] = this.createListener(channel);
    }
    api.getPathForFile = (file: File): string => {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        try {
          const resolved = webUtils.getPathForFile(file);
          if (resolved) return resolved;
        } catch {
          // Fall back to legacy File.path when webUtils rejects synthetic/non-native File objects.
        }
      }
      return (file as File & { path?: string })?.path || '';
    };
    return api;
  }

  expose(): void {
    this._contextBridge.exposeInMainWorld('api', this.buildApi());
  }
}

new PreloadBridge(contextBridge, ipcRenderer).expose();
