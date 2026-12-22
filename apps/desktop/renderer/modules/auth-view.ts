// TypeScript (Browser), renderer/modules/auth-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  export class AuthView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _activeTab: string;
    private _qrRequested: boolean;
    private _lastQrUrl: string;
    private _qrTimerInterval: ReturnType<typeof setInterval> | null;
    private _qrSecondsLeft: number;

    constructor({ dom, ipc, toast, store }: RendererViewDeps) {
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

    bind(): void {
      this._bindApiSection();
      this._bindTabs();
      this._bindLoginActions();
      this._bindEnterShortcuts();
    }

    resetQrRequest(): void {
      this._qrRequested = false;
    }

    render(state: RendererState): void {
      const t: TelemetryState = state.telemetry || {};
      this._renderApiCard(state, t);
      if (this._store.isLoggedIn(state)) {
        this._qrRequested = false;
        this._stopQrCountdown();
        return;
      }
      this._store.showScreen('screenLogin');
      this._renderLoginSteps(state);
    }

    private _renderApiCard(state: RendererState, telemetry: TelemetryState): void {
      this._dom.toggleHidden('noApiKey', !!state.hasApi);
      this._dom.setText('loginClientId', telemetry.clientId || '—');
      this._dom.setText('badgeApiStatus', `${telemetry.dcLabel || 'Aguardando'}${telemetry.pingMs != null ? ' (' + telemetry.pingMs + 'ms)' : ''}`);
      const summary = state.hasApi
        ? (state.apiId ? `Assinatura SHA-256 Verificada · API ID ${state.apiId}` : 'Assinatura SHA-256 Verificada')
        : 'Informe API ID e Hash';
      this._dom.setText('apiSummaryText', summary);
    }

    private _renderLoginSteps(state: RendererState): void {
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
      this._dom.setText('codeHint', `Código enviado para ${state.phone || 'seu celular'}. Confira a mensagem no Telegram do seu celular ou SMS.`);
      this._renderQrState(state);
    }

    private _syncTabButtons(): void {
      for (const tab of this._dom.queryAll('.login-tab')) {
        tab.classList.toggle('active', tab.dataset.aba === this._activeTab);
      }
    }

    private _renderQrState(state: RendererState): void {
      const qr = state.qr;
      const qrUrl = qr && (typeof qr === 'string' ? qr : qr.dataUrl);
      if (qrUrl) {
        this._showQrImage(qrUrl);
      }
      if (!qrUrl) {
        this._showQrLoading();
      }
      if (state.hasApi && this._activeTab === 'qr' && state.status === 'desconectado' && !this._qrRequested) {
        this._qrRequested = true;
        void this._ipc.raw.qrIniciar().catch(() => { this._qrRequested = false; });
      }
      if (state.status === 'aguardando-qr') this._qrRequested = true;
    }

    private _showQrImage(qrDataUrl: string): void {
      const img = this._dom.byId<HTMLImageElement>('qrImg');
      if (img && this._lastQrUrl !== qrDataUrl) {
        this._lastQrUrl = qrDataUrl;
        img.src = qrDataUrl;
      }
      this._dom.toggleHidden('qrLoading', true);
      this._dom.toggleHidden('qrBadge', false);
      this._updateQrCountdown(true);
    }

    private _showQrLoading(): void {
      const img = this._dom.byId<HTMLImageElement>('qrImg');
      if (img) img.removeAttribute('src');
      this._dom.toggleHidden('qrLoading', false);
      this._dom.toggleHidden('qrBadge', true);
      this._updateQrCountdown(false);
    }

    private _stopQrCountdown(): void {
      if (!this._qrTimerInterval) return;
      clearInterval(this._qrTimerInterval);
      this._qrTimerInterval = null;
    }

    private _updateQrCountdown(active: boolean): void {
      const el = this._dom.byId('qrTimer');
      if (!el) return;
      if (!active) {
        this._stopQrCountdown();
        this._lastQrUrl = '';
        el.textContent = 'Gerando sessão...';
        return;
      }
      if (this._qrTimerInterval) return;
      this._qrSecondsLeft = 120;
      this._drawCountdown(el);
      this._qrTimerInterval = setInterval(() => this._tickCountdown(el), 1000);
    }

    private _drawCountdown(el: HTMLElement): void {
      const mins = String(Math.floor(this._qrSecondsLeft / 60)).padStart(2, '0');
      const secs = String(this._qrSecondsLeft % 60).padStart(2, '0');
      el.textContent = `Expira em ${mins}:${secs}`;
    }

    private _tickCountdown(el: HTMLElement): void {
      if (this._qrSecondsLeft > 0) {
        this._qrSecondsLeft -= 1;
        this._drawCountdown(el);
      }
      if (this._qrSecondsLeft <= 0) this._stopQrCountdown();
    }

    private _bindApiSection(): void {
      const toggleBtn = this._dom.byId('btnToggleApiSec')!;
      toggleBtn.onclick = () => {
        const body = this._dom.byId('apiSecBody');
        if (!body) return;
        const collapsed = body.classList.toggle('hidden');
        this._dom.byId('security-specs-content')?.classList.toggle('hidden', collapsed);
        this._dom.byId('apiSecArrow')?.classList.toggle('collapsed', collapsed);
        toggleBtn.setAttribute('aria-expanded', String(!collapsed));
      };
      toggleBtn.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleBtn.click();
        }
      });
      this._dom.byId('btnSaveApi')!.onclick = async () => {
        const res = await this._ipc.call(this._dom.byId('btnSaveApi'), 'salvarApi', {
          apiId: this._dom.byId<HTMLInputElement>('inpApiId')!.value,
          apiHash: this._dom.byId<HTMLInputElement>('inpApiHash')!.value,
        });
        if (!res) return;
        this._dom.byId<HTMLInputElement>('inpApiHash')!.value = '';
        this._qrRequested = false;
        this._toast.show('Credenciais salvas com segurança.');
      };
    }

    private _bindTabs(): void {
      for (const btn of this._dom.queryAll('.login-tab')) {
        btn.addEventListener('click', () => this._switchTab(btn.dataset.aba || ''));
      }
      this._dom.byId('btnGoToPhone')!.onclick = () => this._clickTab('tel');
      this._dom.byId('btnBackToQr')!.onclick = () => this._clickTab('qr');
      this._dom.byId('btnRefreshQr')!.onclick = () => this._refreshQr();
      this._dom.byId('btnTwoStepHelp')?.addEventListener('click', () => { void this._openTwoStepHelp(); });
    }

    private _switchTab(tabName: string): void {
      if (!tabName) return;
      this._activeTab = tabName;
      this._syncTabButtons();
      if (this._activeTab === 'tel') this._ipc.raw.qrCancelar();
      if (this._activeTab === 'qr') this._qrRequested = false;
      if (this._store.state) this.render(this._store.state);
    }

    private _clickTab(tabName: string): void {
      const tab = this._dom.query(`.login-tab[data-aba="${tabName}"]`);
      if (tab) tab.click();
    }

    private _refreshQr(): void {
      this._qrRequested = false;
      this._lastQrUrl = '';
      this._ipc.raw.qrCancelar();
      if (this._store.state) this.render(this._store.state);
    }

    private _bindLoginActions(): void {
      this._dom.byId<HTMLInputElement>('phoneInput')!.addEventListener('input', () => this._updatePhonePreview());
      this._dom.byId('btnSendCode')!.onclick = () => this._sendCode();
      this._dom.byId('btnSignIn')!.onclick = () => this._signInWithCode();
      this._dom.byId('btnBackToPhone')!.onclick = () => {
        this._qrRequested = false;
        this._ipc.raw.qrCancelar();
      };
      this._dom.byId('btnSubmitPassword')!.onclick = () => this._submitPassword();
      this._dom.byId('btnSwitchAccount')!.onclick = () => {
        this._qrRequested = false;
        this._ipc.raw.stopReconnect();
      };
    }

    private async _openTwoStepHelp(): Promise<void> {
      try {
        const result = await this._ipc.raw.openTelegramTwoStepHelp();
        if (!result?.ok) this._toast.show(result?.error || 'Não foi possível abrir a ajuda do Telegram.', true);
      } catch {
        this._toast.show('Não foi possível abrir a ajuda do Telegram.', true);
      }
    }

    private _updatePhonePreview(): void {
      const norm = AuthView.normalizePhone(this._dom.byId<HTMLInputElement>('phoneInput')!.value);
      this._dom.setText('phonePreview', norm ? `Será enviado como: ${norm}` : '');
    }

    private async _sendCode(): Promise<void> {
      const input = this._dom.byId<HTMLInputElement>('phoneInput')!;
      const normalized = AuthView.normalizePhone(input.value);
      input.value = normalized;
      const res = await this._ipc.call(this._dom.byId('btnSendCode'), 'enviarCodigo', normalized);
      if (res) setTimeout(() => this._dom.byId('codeInput')!.focus(), 50);
    }

    private async _signInWithCode(): Promise<void> {
      const res = await this._ipc.call<LoginResult>(this._dom.byId('btnSignIn'), 'entrar', this._dom.byId<HTMLInputElement>('codeInput')!.value);
      if (res && res.needPassword) setTimeout(() => this._dom.byId('passwordInput')!.focus(), 50);
    }

    private async _submitPassword(): Promise<void> {
      try {
        const res = await this._ipc.call(this._dom.byId('btnSubmitPassword'), 'senha', this._dom.byId<HTMLInputElement>('passwordInput')!.value);
        if (res) this._toast.show('Conectado! Montando a unidade...');
      } finally {
        this._dom.byId<HTMLInputElement>('passwordInput')!.value = '';
      }
    }

    private _bindEnterShortcuts(): void {
      const pairs: Array<[string, string]> = [['phoneInput', 'btnSendCode'], ['codeInput', 'btnSignIn'], ['passwordInput', 'btnSubmitPassword']];
      for (const [inputId, buttonId] of pairs) {
        this._bindEnter(inputId, buttonId);
      }
    }

    private _bindEnter(inputId: string, buttonId: string): void {
      const el = this._dom.byId<HTMLInputElement>(inputId);
      if (!el) return;
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this._dom.byId(buttonId)!.click();
      });
    }

    static normalizePhone(raw: string | undefined | null): string {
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
}
