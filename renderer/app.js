// JavaScript (Browser), renderer/app.js, TeleVault Renderer
(function initTeleVaultApp(global) {
  'use strict';

  const UI = global.TeleVaultUI;

  const SCREEN_MAP = {
    unidade: 'screenDrive',
    sync: 'screenSync',
    opcoes: 'screenOptions',
    registro: 'screenLog',
    auditoria: 'screenAudit',
  };

  const CTRL_TAB_MAP = {
    '1': 'unidade',
    '2': 'sync',
    '3': 'opcoes',
    '4': 'registro',
    '5': 'auditoria',
  };

  const SLASH_FOCUS_MAP = {
    sync: 'chatFilter',
    registro: 'logFilter',
    auditoria: 'auditFilter',
  };

  class TeleVaultApp {
    constructor() {
      this._dom = new UI.DomHelper();
      this._toast = new UI.ToastNotifier(this._dom);
      this._ipc = new UI.IpcClient(global.window.api, this._dom, this._toast);
      this._store = new UI.StateStore(this._dom);
      this._views = this._createViews();
    }

    _createViews() {
      const deps = { dom: this._dom, ipc: this._ipc, toast: this._toast, store: this._store };
      const vault = new UI.VaultView(deps);
      return {
        brand: new UI.BrandView(this._dom),
        auth: new UI.AuthView(deps),
        vault,
        drive: new UI.DriveView(deps),
        transfers: new UI.TransfersView(deps),
        sync: new UI.SyncView(deps),
        options: new UI.OptionsView({ ...deps, onLogout: () => vault.resetAll() }),
        updates: new UI.UpdatesView(deps),
        logs: new UI.LogsView(deps),
        audit: new UI.AuditView(deps),
      };
    }

    start() {
      this._bindAllViews();
      this._bindWindowControls();
      this._bindNavigation();
      this._bindKeyboardShortcuts();
      this._ipc.raw.aoMudarEstado((state) => this.render(state));
      this._ipc.call(null, 'estado').then((state) => {
        if (state) this.render(state);
      });
    }

    render(state) {
      this._store.setState(state);
      this._views.brand.render(state);
      this._views.auth.render(state);
      this._renderAuthenticatedScreen(state);
      this._views.vault.render(state);
      this._views.drive.render(state);
      this._views.options.render(state);
      this._views.updates.render(state);
      this._views.transfers.onStateChange(state);
      this._views.logs.render(state.log || []);
    }

    _renderAuthenticatedScreen(state) {
      if (!this._store.isLoggedIn(state)) return;
      const screenId = SCREEN_MAP[this._store.screen] || 'screenDrive';
      this._store.showScreen(screenId);
      this._views.sync.render(state);
      if (this._store.screen === 'auditoria') this._views.audit.renderTelemetry(state);
    }

    _bindAllViews() {
      this._views.auth.bind();
      this._views.vault.bind();
      this._views.drive.bind();
      this._views.transfers.bind();
      this._views.sync.bind();
      this._views.options.bind();
      this._views.updates.bind();
      this._views.logs.bind();
      this._views.audit.bind();
    }

    _bindWindowControls() {
      this._dom.byId('btnWinMin').onclick = () => this._ipc.raw.winMinimize();
      this._dom.byId('btnWinMax').onclick = () => this._ipc.raw.winMaximize();
      this._dom.byId('btnWinClose').onclick = () => this._ipc.raw.winClose();
    }

    _bindNavigation() {
      for (const btn of this._dom.queryAll('.nav')) {
        btn.addEventListener('click', () => this._navigateTo(btn));
      }
    }

    _navigateTo(activeBtn) {
      for (const btn of this._dom.queryAll('.nav')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      const screen = activeBtn.dataset.tela;
      this._store.setScreen(screen);
      this._onScreenActivated(screen);
      if (this._store.state) this.render(this._store.state);
    }

    _onScreenActivated(screen) {
      if (screen === 'opcoes') this._views.options.load();
      if (screen === 'sync') this._views.sync.ensureChatsLoaded();
      if (screen === 'auditoria') this._views.audit.load();
    }

    _bindKeyboardShortcuts() {
      document.addEventListener('keydown', (e) => this._handleKeydown(e));
    }

    _handleKeydown(e) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (this._handleCtrlShortcut(e)) return;
      }
      if (this._isTypingFocused()) return;
      this._handlePlainShortcut(e);
    }

    _isTypingFocused() {
      const tag = document.activeElement && document.activeElement.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    }

    _handleCtrlShortcut(e) {
      if (this._trySwitchTabShortcut(e)) return true;
      return this._tryActionShortcut(e);
    }

    _trySwitchTabShortcut(e) {
      const targetScreen = CTRL_TAB_MAP[e.key];
      if (!targetScreen || !this._store.isLoggedIn()) return false;
      e.preventDefault();
      const btn = this._dom.query(`.nav[data-tela="${targetScreen}"]`);
      if (btn) btn.click();
      return true;
    }

    _tryActionShortcut(e) {
      const key = e.key.toLowerCase();
      const screen = this._store.screen;
      const actionMap = {
        k: screen === 'registro' ? 'btnClearLogs' : null,
        e: screen === 'auditoria' ? 'btnAuditExport' : null,
        s: screen === 'sync' ? 'btnSyncNow' : null,
      };
      const btnId = actionMap[key];
      if (!btnId) return false;
      e.preventDefault();
      this._dom.byId(btnId).click();
      return true;
    }

    _handlePlainShortcut(e) {
      if (e.key === '/') {
        this._focusScreenFilter(e);
        return;
      }
      if (this._store.screen !== 'registro') return;
      if (e.code === 'Space') this._triggerShortcutClick(e, 'btnPauseLogs');
      if (e.key === 'End') this._triggerShortcutClick(e, 'btnLogEnd');
    }

    _focusScreenFilter(e) {
      const targetId = SLASH_FOCUS_MAP[this._store.screen];
      if (!targetId) return;
      e.preventDefault();
      this._dom.byId(targetId).focus();
    }

    _triggerShortcutClick(e, buttonId) {
      e.preventDefault();
      this._dom.byId(buttonId).click();
    }
  }

  const app = new TeleVaultApp();
  app.start();
})(window);
