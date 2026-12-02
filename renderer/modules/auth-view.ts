// JavaScript (Browser), renderer/modules/auth-view.js, TeleVault Renderer
(function initAuthViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});

  class AuthView {
    constructor({ dom, ipc, toast, store }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._activeTab = 'qr';
      this._qrRequested = false;
      this._lastQrUrl = '';
      this._qrTimerInterval = null;
      this._qrSecondsLeft = 120;
    }

    bind() {
      this._bindApiSection();
      this._bindTabs();
      this._bindLoginActions();
      this._bindEnterShortcuts();
    }

    resetQrRequest() {
      this._qrRequested = false;
    }

    render(state) {
      const t = state.telemetry || {};
      this._renderApiCard(state, t);
      if (this._store.isLoggedIn(state)) {
        this._qrRequested = false;
        this._stopQrCountdown();
        return;
      }
      this._store.showScreen('screenLogin');
      this._renderLoginSteps(state);
    }

    _renderApiCard(state, telemetry) {
      this._dom.toggleHidden('noApiKey', !!state.hasApi);
      this._dom.setText('loginClientId', telemetry.clientId || '—');
      this._dom.setText('badgeApiStatus', `${telemetry.dcLabel || 'Aguardando'}${telemetry.pingMs != null ? ' (' + telemetry.pingMs + 'ms)' : ''}`);
      const summary = state.hasApi
        ? (state.apiId ? `Assinatura SHA-256 Verificada · API ID ${state.apiId}` : 'Assinatura SHA-256 Verificada')
        : 'Informe API ID e Hash';
      this._dom.setText('apiSummaryText', summary);
    }

    _renderLoginSteps(state) {
      const reconnecting = state.status === 'reconectando';
      const initial = state.status === 'desconectado' || state.status === 'aguardando-qr';
      this._dom.toggleHidden('stepReconnecting', !reconnecting);
      this._dom.setText('reconnectingHint', state.semRede
        ? 'Sem internet ou o Telegram não respondeu. Tentando de novo sozinho... (o login continua salvo)'
        : 'Usando o login salvo. Não precisa escanear de novo.');
      this._dom.toggleHidden('loginTabs', !(initial && state.hasApi));
      this._dom.toggleHidden('stepQr', !(initial && state.hasApi && this._activeTab === 'qr'));
      this._dom.toggleHidden('stepPhone', !(initial && state.hasApi && this._activeTab === 'tel'));
      this._dom.toggleHidden('stepCode', state.status !== 'aguardando-codigo');
      this._dom.toggleHidden('stepPassword', state.status !== 'aguardando-senha');
      this._syncTabButtons();
      this._dom.setText('codeHint', `Código enviado para ${state.phone}. Confira a mensagem no Telegram do seu celular ou SMS.`);
      this._renderQrState(state);
    }

    _syncTabButtons() {
      for (const tab of this._dom.queryAll('.login-tab')) {
        tab.classList.toggle('active', tab.dataset.aba === this._activeTab);
      }
    }

    _renderQrState(state) {
      const qrUrl = state.qr && (typeof state.qr === 'string' ? state.qr : state.qr.dataUrl);
      if (qrUrl) {
        this._showQrImage(qrUrl);
      }
      if (!qrUrl) {
        this._showQrLoading();
      }
      if (state.hasApi && this._activeTab === 'qr' && state.status === 'desconectado' && !this._qrRequested) {
        this._qrRequested = true;
        this._ipc.raw.qrIniciar();
      }
      if (state.status === 'aguardando-qr') this._qrRequested = true;
    }

    _showQrImage(qrDataUrl) {
      const img = this._dom.byId('qrImg');
      if (img && this._lastQrUrl !== qrDataUrl) {
        this._lastQrUrl = qrDataUrl;
        img.src = qrDataUrl;
      }
      this._dom.toggleHidden('qrLoading', true);
      this._dom.toggleHidden('qrBadge', false);
      this._updateQrCountdown(true);
    }

    _showQrLoading() {
      const img = this._dom.byId('qrImg');
      if (img) img.removeAttribute('src');
      this._dom.toggleHidden('qrLoading', false);
      this._dom.toggleHidden('qrBadge', true);
      this._updateQrCountdown(false);
    }

    _stopQrCountdown() {
      if (!this._qrTimerInterval) return;
      clearInterval(this._qrTimerInterval);
      this._qrTimerInterval = null;
    }

    _updateQrCountdown(active) {
      const el = this._dom.byId('qrTimer');
      if (!el) return;
      if (!active) {
        this._stopQrCountdown();
        this._lastQrUrl = '';
        el.textContent = 'Gerando sessão…';
        return;
      }
      if (this._qrTimerInterval) return;
      this._qrSecondsLeft = 120;
      this._drawCountdown(el);
      this._qrTimerInterval = setInterval(() => this._tickCountdown(el), 1000);
    }

    _drawCountdown(el) {
      const mins = String(Math.floor(this._qrSecondsLeft / 60)).padStart(2, '0');
      const secs = String(this._qrSecondsLeft % 60).padStart(2, '0');
      el.textContent = `Expira em ${mins}:${secs}`;
    }

    _tickCountdown(el) {
      if (this._qrSecondsLeft > 0) {
        this._qrSecondsLeft -= 1;
        this._drawCountdown(el);
      }
      if (this._qrSecondsLeft <= 0) this._stopQrCountdown();
    }

    _bindApiSection() {
      this._dom.byId('btnToggleApiSec').onclick = () => {
        const collapsed = this._dom.byId('apiSecBody').classList.toggle('hidden');
        this._dom.byId('apiSecArrow').classList.toggle('collapsed', collapsed);
      };
      this._dom.byId('btnSaveApi').onclick = async () => {
        const res = await this._ipc.call(this._dom.byId('btnSaveApi'), 'salvarApi', {
          apiId: this._dom.byId('inpApiId').value,
          apiHash: this._dom.byId('inpApiHash').value,
        });
        if (!res) return;
        this._dom.byId('inpApiHash').value = '';
        this._qrRequested = false;
        this._toast.show('Credenciais salvas com segurança.');
      };
    }

    _bindTabs() {
      for (const btn of this._dom.queryAll('.login-tab')) {
        btn.addEventListener('click', () => this._switchTab(btn.dataset.aba));
      }
      this._dom.byId('btnGoToPhone').onclick = () => this._clickTab('tel');
      this._dom.byId('btnBackToQr').onclick = () => this._clickTab('qr');
      this._dom.byId('btnRefreshQr').onclick = () => this._refreshQr();
    }

    _switchTab(tabName) {
      this._activeTab = tabName;
      this._syncTabButtons();
      if (this._activeTab === 'tel') this._ipc.raw.qrCancelar();
      if (this._activeTab === 'qr') this._qrRequested = false;
      if (this._store.state) this.render(this._store.state);
    }

    _clickTab(tabName) {
      const tab = this._dom.query(`.login-tab[data-aba="${tabName}"]`);
      if (tab) tab.click();
    }

    _refreshQr() {
      this._qrRequested = false;
      this._lastQrUrl = '';
      this._ipc.raw.qrCancelar();
      if (this._store.state) this.render(this._store.state);
    }

    _bindLoginActions() {
      this._dom.byId('phoneInput').addEventListener('input', () => this._updatePhonePreview());
      this._dom.byId('btnSendCode').onclick = () => this._sendCode();
      this._dom.byId('btnSignIn').onclick = () => this._signInWithCode();
      this._dom.byId('btnBackToPhone').onclick = () => {
        this._qrRequested = false;
        this._ipc.raw.qrCancelar();
      };
      this._dom.byId('btnSubmitPassword').onclick = () => this._submitPassword();
      this._dom.byId('btnSwitchAccount').onclick = () => {
        this._qrRequested = false;
        this._ipc.raw.pararReconexao();
      };
    }

    _updatePhonePreview() {
      const norm = AuthView.normalizePhone(this._dom.byId('phoneInput').value);
      this._dom.setText('phonePreview', norm ? `Será enviado como: ${norm}` : '');
    }

    async _sendCode() {
      const normalized = AuthView.normalizePhone(this._dom.byId('phoneInput').value);
      this._dom.byId('phoneInput').value = normalized;
      const res = await this._ipc.call(this._dom.byId('btnSendCode'), 'enviarCodigo', normalized);
      if (res) setTimeout(() => this._dom.byId('codeInput').focus(), 50);
    }

    async _signInWithCode() {
      const res = await this._ipc.call(this._dom.byId('btnSignIn'), 'entrar', this._dom.byId('codeInput').value);
      if (res && res.needPassword) setTimeout(() => this._dom.byId('passwordInput').focus(), 50);
    }

    async _submitPassword() {
      try {
        const res = await this._ipc.call(this._dom.byId('btnSubmitPassword'), 'senha', this._dom.byId('passwordInput').value);
        if (res) this._toast.show('Conectado! Montando a unidade...');
      } finally {
        this._dom.byId('passwordInput').value = '';
      }
    }

    _bindEnterShortcuts() {
      const pairs = [['phoneInput', 'btnSendCode'], ['codeInput', 'btnSignIn'], ['passwordInput', 'btnSubmitPassword']];
      for (const [inputId, buttonId] of pairs) {
        this._bindEnter(inputId, buttonId);
      }
    }

    _bindEnter(inputId, buttonId) {
      const el = this._dom.byId(inputId);
      if (!el) return;
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this._dom.byId(buttonId).click();
      });
    }

    static normalizePhone(raw) {
      const text = String(raw || '').trim();
      const hasPlus = text.startsWith('+') || text.startsWith('00');
      let digits = text.replace(/[^0-9]/g, '');
      if (text.startsWith('00')) digits = digits.slice(2);
      if (!digits) return '';
      if (hasPlus) return '+' + digits;
      if (digits.length === 10 || digits.length === 11) return '+55' + digits;
      return '+' + digits;
    }
  }

  UI.AuthView = AuthView;
})(window);
