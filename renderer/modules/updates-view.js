// JavaScript (Browser), renderer/modules/updates-view.js, TeleVault Renderer
(function initUpdatesViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});

  const UNAVAILABLE_PATTERN = /404|not found|n[ãa]o encontrad|repository|reposit[oó]rio|releases\.atom|no published versions|cannot find latest|latest\.yml/;

  class UpdatesView {
    constructor({ dom, ipc, toast, store }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
    }

    bind() {
      this._dom.byId('btnCheckUpdates').onclick = () => this._checkUpdates();
      this._dom.byId('btnInstallUpdate').onclick = () => this._ipc.call(this._dom.byId('btnInstallUpdate'), 'installUpdate');
      this._dom.byId('btnTitlebarUpdate').onclick = () => this._ipc.call(this._dom.byId('btnTitlebarUpdate'), 'installUpdate');
    }

    render(state) {
      const status = state.updateStatus || { state: 'idle', version: null, error: null };
      if (UpdatesView.isUnavailable(status)) {
        this._hideAllUpdateControls();
        return;
      }
      this._dom.toggleHidden('cardUpdate', false);
      this._dom.toggleHidden('btnCheckUpdates', false);
      const currentVer = UpdatesView.formatVersion(state.appVersion || (state.brand && state.brand.appVersion));
      const nextVer = UpdatesView.formatVersion(status.version);
      this._dom.setText('updCurrentVersion', currentVer);
      this._applyStatusPresentation(status, currentVer, nextVer);
      this._syncActionButtons(status, nextVer);
    }

    _hideAllUpdateControls() {
      this._dom.toggleHidden('cardUpdate', true);
      this._dom.toggleHidden('btnCheckUpdates', true);
      this._dom.toggleHidden('btnInstallUpdate', true);
      this._dom.toggleHidden('btnTitlebarUpdate', true);
    }

    _applyStatusPresentation(status, currentVer, nextVer) {
      const descriptor = this._describeStatus(status, currentVer, nextVer);
      this._dom.setText('updStateTitle', descriptor.title);
      this._dom.setText('updStateDetail', descriptor.detail);
      const badge = this._dom.byId('updStateBadge');
      if (!badge) return;
      badge.className = descriptor.badgeClass;
      badge.textContent = descriptor.badgeText;
    }

    _describeStatus(status, currentVer, nextVer) {
      const table = {
        checking: {
          title: 'Verificando...',
          detail: 'Consultando GitHub Releases...',
          badgeClass: 'sec-chip',
          badgeText: '● Verificando...',
        },
        downloading: {
          title: `Baixando ${nextVer || 'atualização'}...`,
          detail: 'Download em segundo plano em andamento.',
          badgeClass: 'sec-chip',
          badgeText: '● Baixando...',
        },
        downloaded: {
          title: `Atualização ${nextVer} pronta`,
          detail: 'Reinicie o aplicativo para concluir a instalação.',
          badgeClass: 'badge-green-sm',
          badgeText: '● Pronta',
        },
        error: {
          title: 'Erro na verificação',
          detail: UpdatesView.shortMessage(status.error),
          badgeClass: 'badge-err-sm',
          badgeText: '● Erro',
        },
      };
      return table[status.state] || {
        title: 'Atualizado',
        detail: `Você está na versão ${currentVer}.`,
        badgeClass: 'badge-green-sm',
        badgeText: '● Atualizado',
      };
    }

    _syncActionButtons(status, nextVer) {
      const btnCheck = this._dom.byId('btnCheckUpdates');
      if (btnCheck) btnCheck.disabled = status.state === 'checking' || status.state === 'downloading';
      const ready = status.state === 'downloaded';
      this._dom.toggleHidden('btnInstallUpdate', !ready);
      this._dom.toggleHidden('btnTitlebarUpdate', !ready);
      if (ready) {
        this._dom.setText('titlebarUpdateLabel', nextVer ? `Reiniciar para atualizar (${nextVer})` : 'Reiniciar para atualizar');
      }
    }

    async _checkUpdates() {
      const btn = this._dom.byId('btnCheckUpdates');
      btn.disabled = true;
      this._renderPreviewStatus({ state: 'checking', version: null, error: null });
      const status = await this._fetchUpdateStatus(btn);
      this._renderPreviewStatus(status);
      this._notifyCheckResult(status);
    }

    async _fetchUpdateStatus(btn) {
      try {
        const res = await this._ipc.raw.checkForUpdates();
        if (res && res.ok && res.data) return res.data;
        return { state: 'error', error: (res && res.error) || 'Falha ao verificar atualizações.' };
      } catch (err) {
        return { state: 'error', error: (err && err.message) || 'Erro de comunicação.' };
      } finally {
        btn.disabled = false;
      }
    }

    _renderPreviewStatus(status) {
      if (!this._store.state) return;
      this.render({ ...this._store.state, updateStatus: status });
    }

    _notifyCheckResult(status) {
      if (UpdatesView.isUnavailable(status)) return;
      if (status.state === 'error') {
        this._toast.show(UpdatesView.shortMessage(status.error), true);
        return;
      }
      if (status.state === 'idle') this._toast.show('Aplicativo já está atualizado.');
    }

    static formatVersion(raw) {
      if (!raw) return '';
      const str = String(raw);
      return str.startsWith('v') ? str : `v${str}`;
    }

    static shortMessage(value, fallback = 'Falha ao verificar atualizações.') {
      if (typeof value !== 'string') return fallback;
      const clean = value
        .replace(/<[^>]*>/g, ' ')
        .replace(/&[a-z#0-9]{2,10};/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) return fallback;
      return clean.length > 200 ? `${clean.slice(0, 197).trimEnd()}...` : clean;
    }

    static isUnavailable(status) {
      if (!status || typeof status !== 'object') return false;
      if (status.state === 'unavailable') return true;
      if (status.state !== 'error') return false;
      const raw = String(status.error == null ? '' : status.error).toLowerCase();
      return UNAVAILABLE_PATTERN.test(raw);
    }
  }

  UI.UpdatesView = UpdatesView;
})(window);
