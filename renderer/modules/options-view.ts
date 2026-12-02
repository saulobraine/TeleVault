// JavaScript (Browser), renderer/modules/options-view.js, TeleVault Renderer
(function initOptionsViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});
  const { Formatters } = UI;

  class OptionsView {
    constructor({ dom, ipc, toast, onLogout }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._onLogout = onLogout;
      this._reqSeq = 0;
      this._autoSaveTimer = null;
      this._loaded = false;
    }

    bind() {
      this._bindToggles();
      this._bindCacheControls();
      this._bindTransferControls();
      this._bindActionButtons();
    }

    render(state) {
      if (!this._loaded) {
        this._loaded = true;
        this.load();
      }
      this._renderThumbnailInfo(state);
      this._renderCacheTelemetry(state);
    }

    async load() {
      const seq = ++this._reqSeq;
      const opts = await this._ipc.call(null, 'opcoes');
      if (!opts || seq !== this._reqSeq) return;
      this._applyLoadedOptions(opts);
    }

    _applyLoadedOptions(opts) {
      this._dom.byId('optAutoMount').checked = opts.autoMount;
      this._dom.byId('optAutoStart').checked = opts.autoStart;
      this._updateAutoStartNotice(opts.autoStartBloqueadoPeloWindows === true);
      this._dom.byId('optThumbnails').checked = opts.miniaturas;
      this._updateCacheVisual(opts.cacheSizeGB);
      this._dom.byId('optTransfers').value = String(OptionsView.clampTransfers(opts.transfersSimultaneas));
    }

    _renderThumbnailInfo(state) {
      const mi = state.miniaturas;
      this._dom.setText('infoThumbnails', this._formatThumbnailText(mi, state.mounted));
      const previewText = state.previas
        ? `Em uso: ${Formatters.bytes(state.previas.bytes)} (${state.previas.arquivos.toLocaleString('pt-BR')} prévias)`
        : (state.dataDir || 'Dados locais gerenciados automaticamente');
      this._dom.setText('infoPreviews', previewText);
      if (state.previas) this._dom.setText('badgeCacheUsage', Formatters.bytes(state.previas.bytes));
    }

    _formatThumbnailText(mi, mounted) {
      if (!mi || !mi.ligado) return 'Pré-carregamento desligado.';
      if (!mounted) return 'Começa quando a unidade estiver montada.';
      if (!mi.total) {
        return mi.ativo
          ? 'Começando...'
          : 'Gera cache rápido de previews para imagens e vídeos dentro do Windows Explorer';
      }
      const suffix = mi.rodando ? ' — preparando...' : (mi.feitos >= mi.total ? ' ✓' : '');
      return `${mi.feitos.toLocaleString('pt-BR')} de ${mi.total.toLocaleString('pt-BR')} prontos${suffix}`;
    }

    _renderCacheTelemetry(state) {
      if (!state.telemetry || typeof state.telemetry.cacheFreeBytes !== 'number') return;
      this._dom.setText('optCacheFree', `${Formatters.bytes(state.telemetry.cacheFreeBytes)} livres`);
    }

    _bindToggles() {
      this._dom.byId('optAutoMount').addEventListener('change', () => this.saveCurrent({ silent: true }));
      this._dom.byId('optAutoStart').addEventListener('change', () => {
        this._updateAutoStartNotice(false);
        this.saveCurrent({ silent: true });
      });
      this._dom.byId('optThumbnails').addEventListener('change', () => this.saveCurrent({ silent: true }));
    }

    _bindCacheControls() {
      this._dom.byId('btnCacheUp').onclick = () => this._stepCache(1);
      this._dom.byId('btnCacheDown').onclick = () => this._stepCache(-1);
      this._dom.byId('optCache').addEventListener('input', (e) => this._onCacheInput(e));
      this._dom.byId('optCache').addEventListener('change', (e) => this._onCacheCommit(e));
    }

    _stepCache(delta) {
      const current = Number(this._dom.byId('optCache').value) || 10;
      this._updateCacheVisual(current + delta);
      this.saveCurrent({ silent: true });
    }

    _onCacheInput(event) {
      const val = Number(event.target.value);
      if (!Number.isFinite(val) || val <= 0) return;
      this._updateCacheVisual(val);
      this.scheduleAutoSave(300);
    }

    _onCacheCommit(event) {
      const val = Number(event.target.value);
      if (Number.isFinite(val) && val > 0) this._updateCacheVisual(val);
      this.saveCurrent({ silent: true });
    }

    _bindTransferControls() {
      this._dom.byId('btnTransfMinus').onclick = () => this._stepTransfers(-1);
      this._dom.byId('btnTransfPlus').onclick = () => this._stepTransfers(1);
      this._dom.byId('optTransfers').addEventListener('change', () => {
        const inp = this._dom.byId('optTransfers');
        inp.value = String(OptionsView.clampTransfers(inp.value));
        this.saveCurrent({ silent: true });
      });
    }

    _stepTransfers(delta) {
      const inp = this._dom.byId('optTransfers');
      const current = Number(inp.value) || 4;
      inp.value = String(OptionsView.clampTransfers(current + delta));
      this.saveCurrent({ silent: true });
    }

    _bindActionButtons() {
      this._dom.byId('btnSaveOptions').onclick = () => this.saveCurrent({ silent: false });
      this._dom.byId('btnBackup').onclick = () => this._runBackup();
      this._dom.byId('btnOpenDataDir').onclick = () => this._ipc.raw.abrirDados();
      this._dom.byId('btnClearPreviews').onclick = () => this._clearCache('btnClearPreviews', 'Cache de carregamento limpo.');
      this._dom.byId('btnClearSyncCache').onclick = () => this._clearCache('btnClearSyncCache', 'Cache local limpo.');
      this._dom.byId('btnLogout').onclick = () => this._logout();
    }

    async _runBackup() {
      if (await this._ipc.call(this._dom.byId('btnBackup'), 'backup')) {
        this._toast.show('Índice salvo no canal.');
      }
    }

    async _clearCache(buttonId, message) {
      if (await this._ipc.call(this._dom.byId(buttonId), 'limparPrevias')) {
        this._toast.show(message);
      }
    }

    async _logout() {
      if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
      try {
        await this._ipc.call(this._dom.byId('btnLogout'), 'sair');
      } finally {
        if (this._onLogout) this._onLogout();
      }
    }

    scheduleAutoSave(delayMs = 300) {
      this._clearAutoSaveTimer();
      this._autoSaveTimer = setTimeout(() => {
        this._autoSaveTimer = null;
        this.saveCurrent({ silent: true });
      }, delayMs);
    }

    _clearAutoSaveTimer() {
      if (!this._autoSaveTimer) return;
      clearTimeout(this._autoSaveTimer);
      this._autoSaveTimer = null;
    }

    async saveCurrent({ silent = false } = {}) {
      this._clearAutoSaveTimer();
      const seq = ++this._reqSeq;
      const transfersSimultaneas = OptionsView.clampTransfers(this._dom.byId('optTransfers').value);
      this._dom.byId('optTransfers').value = String(transfersSimultaneas);
      const btn = silent ? null : this._dom.byId('btnSaveOptions');
      const res = await this._ipc.call(btn, 'salvarOpcoes', this._readFormPayload(transfersSimultaneas));
      this._applySaveResponse(res, seq);
      if (res && !silent) this._toast.show('Opções salvas.');
      return res;
    }

    _readFormPayload(transfersSimultaneas) {
      return {
        autoMount: this._dom.byId('optAutoMount').checked,
        autoStart: this._dom.byId('optAutoStart').checked,
        cacheSizeGB: Math.max(1, Math.min(500, Number(this._dom.byId('optCache').value) || 10)),
        miniaturas: this._dom.byId('optThumbnails').checked,
        transfersSimultaneas,
      };
    }

    _applySaveResponse(res, seq) {
      if (!res || typeof res !== 'object' || seq !== this._reqSeq) return;
      if (typeof res.autoStart === 'boolean') this._dom.byId('optAutoStart').checked = res.autoStart;
      if ('autoStartBloqueadoPeloWindows' in res) {
        this._updateAutoStartNotice(res.autoStartBloqueadoPeloWindows === true);
      }
    }

    _updateCacheVisual(gb) {
      const value = Math.max(1, Math.min(500, Number(gb) || 10));
      const pct = Math.min(100, Math.max(2, Math.round((value / 50) * 100)));
      this._dom.byId('optCache').value = String(value);
      this._dom.setText('optCacheAllocated', `${value.toFixed(1)} GB`);
      this._dom.setText('optCachePct', `${pct}%`);
      this._dom.byId('optCacheBar').style.width = `${pct}%`;
    }

    _updateAutoStartNotice(blocked) {
      const el = this._dom.byId('windowsAutoStartNotice');
      if (!el) return;
      el.textContent = blocked ? 'Desativado pelo Windows' : '';
      el.classList.toggle('hidden', !blocked);
    }

    static clampTransfers(value) {
      return Math.max(1, Math.min(10, Math.round(Number(value) || 4)));
    }
  }

  UI.OptionsView = OptionsView;
})(window);
