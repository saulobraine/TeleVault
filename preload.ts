'use strict';

const { contextBridge, ipcRenderer } = require('electron');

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
  'pararReconexao',
  'limparPrevias',
  'montar',
  'desmontar',
  'instalarWinfsp',
  'abrirUnidade',
  'openDriveFile',
  'openDriveFolder',
  'letras',
  'backup',
  'conversas',
  'salvarSync',
  'sincronizar',
  'verificarFaltantesSync',
  'buscarMudancas',
  'reativarPasta',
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
  'exportarLogs',
  'auditoriaEventos',
  'auditoriaVerificar',
  'auditoriaExportar',
  'checkForUpdates',
  'installUpdate',
]);

const EVENT_BINDINGS = Object.freeze({
  aoErro: 'erro',
  aoIntegridade: 'integridade',
  aoMudarEstado: 'estado',
});

/**
 * Exposes a safe, sandboxed IPC bridge to the renderer process.
 */
class PreloadBridge {
  constructor(bridge, renderer) {
    this._contextBridge = bridge;
    this._ipcRenderer = renderer;
  }

  createInvoker(channel) {
    return (...args) => this._ipcRenderer.invoke(channel, ...args);
  }

  createListener(channel) {
    return (callback) => this._ipcRenderer.on(channel, (_event, payload) => callback(payload));
  }

  buildApi() {
    const api = {};
    for (const channel of INVOKE_CHANNELS) {
      api[channel] = this.createInvoker(channel);
    }
    for (const [methodName, channel] of Object.entries(EVENT_BINDINGS)) {
      api[methodName] = this.createListener(channel);
    }
    return api;
  }

  expose() {
    this._contextBridge.exposeInMainWorld('api', this.buildApi());
  }
}

new PreloadBridge(contextBridge, ipcRenderer).expose();
