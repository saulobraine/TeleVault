// TypeScript (Browser), renderer/modules/brand-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  export class BrandView {
    private _dom: DomHelper;

    constructor(dom: DomHelper) {
      this._dom = dom;
    }

    render(state: RendererState): void {
      this._applyBrand(state.brand, state.appVersion);
      this._renderUser(state);
      this._renderBars(state);
      this._renderSubsystemBadges(state);
    }

    private _applyBrand(brand: BrandState, appVersion: string | undefined): void {
      if (!brand) return;
      const ver = String(appVersion || brand.appVersion || '').replace(/^v/i, '');
      document.title = brand.appName;
      this._dom.setText('brandName', brand.appName);
      this._dom.setText('brandTagline', brand.tagline);
      this._dom.setText('titlebarTitle', ver ? `${brand.appName} v${ver} — ${brand.tagline}` : `${brand.appName} — ${brand.tagline}`);
      this._dom.setText('loginAuthBadge', ver ? `AUTENTICAÇÃO MTPROTO V${ver}` : 'AUTENTICAÇÃO MTPROTO');
      this._dom.setText('driveVersionBadge', ver ? `v${ver}` : '');
      this._dom.setText('optionsVersionChip', ver ? `PREFERÊNCIAS V${ver}` : 'PREFERÊNCIAS');
      this._dom.setText('consoleSocketLabel', ver ? `console://tele-vault-v${ver}/runtime.sock` : 'console://tele-vault/runtime.sock');
      this._applyRuntimeFooterBrand(brand, ver);
      this._dom.setText('brandLoginChannel', brand.channelTitle);
      this._dom.setText('brandWinfspNotice', brand.appName);
      this._dom.setText('brandDriveName', brand.volumeLabel);
      this._dom.setText('brandOtherDevices', brand.appName);
    }

    private _applyRuntimeFooterBrand(brand: BrandState, ver: string): void {
      const upperName = String(brand.appName || 'TeleVault').toUpperCase();
      const slugUpper = String(brand.appName || 'TELEVAULT').replace(/[^a-z0-9]+/gi, '').toUpperCase();
      this._dom.setText('optionsRuntimeMeta', ver ? `${upperName} RUNTIME DESKTOP / v${ver}` : `${upperName} RUNTIME DESKTOP`);
      this._dom.setText('optionsConsolePipe', `CONSOLE RPC: IPC_LOCAL_PIPE://${slugUpper}`);
    }

    private _renderUser(state: RendererState): void {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      const label = state.user ? (state.user.name || state.user.phone || '') : 'Não conectado';
      this._renderSidebarUser(label, loggedIn, state.user?.photoDataUrl);
      const t: TelemetryState = state.telemetry || {};
      const meta = `ID: ${(state.user && state.user.id) || '—'} · DataCenter: ${t.dcLabel || '—'}`;
      this._dom.setText('optAccountUser', label);
      this._dom.setText('optAccountMeta', meta);
      this._dom.setText('optAccountPing', `PING ${t.pingMs != null ? t.pingMs + 'ms' : '—'}`);
      this._dom.setText('profilePopName', label || 'Desconectado');
      this._dom.setText('profilePopMeta', meta);
    }

    private _renderSidebarUser(label: string, loggedIn: boolean, photoDataUrl?: string | null): void {
      const userEl = this._dom.byId('userInfo');
      if (!userEl) return;
      const bold = document.createElement('b');
      bold.textContent = label;
      const sub = document.createElement('span');
      sub.textContent = loggedIn ? 'Conectado' : 'Aguardando login';
      userEl.replaceChildren(bold, sub);
      this._renderSidebarAvatar(photoDataUrl);
      const dot = this._dom.byId('userDot');
      if (dot) dot.classList.toggle('off', !loggedIn);
    }

    private _renderSidebarAvatar(photoDataUrl?: string | null): void {
      const avatar = this._dom.query('.sidebar-footer .user-avatar');
      if (!avatar) return;
      const existing = avatar.querySelector('img');
      if (!photoDataUrl) {
        avatar.classList.remove('has-photo');
        if (existing) existing.remove();
        return;
      }
      const image = existing || document.createElement('img');
      image.className = 'user-avatar-image';
      image.alt = '';
      image.setAttribute('aria-hidden', 'true');
      image.draggable = false;
      if (image.getAttribute('src') !== photoDataUrl) image.src = photoDataUrl;
      if (!existing) avatar.insertBefore(image, avatar.firstChild);
      avatar.classList.add('has-photo');
    }

    private _renderBars(state: RendererState): void {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      const t: TelemetryState = state.telemetry || {};
      const connectivity = state.connectivity?.state;
      const networkOffline = connectivity === 'offline';
      const networkUnstable = connectivity === 'unstable';
      const pill = this._dom.byId('titlebarStatusPill');
      if (pill) {
        pill.textContent = networkOffline
          ? 'SEM INTERNET · TRANSFERÊNCIAS PAUSADAS'
          : networkUnstable
            ? 'REDE INSTÁVEL · MONITORANDO'
            : loggedIn ? 'TELEGRAM MTPROTO ATIVO' : (state.status === 'reconectando' ? 'RECONECTANDO...' : 'AGUARDANDO LOGIN');
        pill.classList.toggle('offline', networkOffline || !loggedIn);
        pill.classList.toggle('unstable', networkUnstable && !networkOffline);
      }
      const sock = this._dom.byId('statusSocket');
      if (sock) {
        sock.textContent = loggedIn ? 'SOCKET MTPROTO CONECTADO' : 'SOCKET DESCONECTADO';
        sock.classList.toggle('off', !loggedIn);
      }
      this._renderEngineStateFooter(state, loggedIn);
      this._dom.setText('statusDcVal', t.dcLabel || '—');
      this._dom.setText('statusLatencyVal', t.pingMs != null ? `${t.pingMs}ms` : '—');
      this._dom.setText('statusRamVal', t.ramBytes ? Formatters.bytes(t.ramBytes) : '—');
      this._dom.setText('statusSyncText', state.sync && state.sync.rodando ? 'SINCRONIA EM ANDAMENTO' : 'SINCRONIA ESTÁVEL');
    }

    private _renderEngineStateFooter(state: RendererState, loggedIn: boolean): void {
      const el = this._dom.byId('optionsEngineState');
      if (!el) return;
      if (state.connectivity?.state === 'offline') {
        el.textContent = 'ESTADO: SEM INTERNET · TRANSFERÊNCIAS PAUSADAS';
        el.className = 'text-err';
        return;
      }
      if (state.connectivity?.state === 'unstable') {
        el.textContent = 'ESTADO: REDE INSTÁVEL · MONITORANDO';
        el.className = 'text-err';
        return;
      }
      if (state.semRede) {
        el.textContent = 'ESTADO: SEM REDE';
        el.className = 'text-err';
        return;
      }
      if (loggedIn) {
        el.textContent = 'ESTADO: EM OPERAÇÃO NOMINAL';
        el.className = 'text-green';
        return;
      }
      if (state.status === 'reconectando') {
        el.textContent = 'ESTADO: RECONECTANDO';
        el.className = 'text-cyan';
        return;
      }
      el.textContent = 'ESTADO: AGUARDANDO LOGIN';
      el.className = 'text-muted';
    }

    private _renderSubsystemBadges(state: RendererState): void {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      this._dom.setText('regSubWinFsp', state.winfsp ? '● VFS PRONTO' : '● INDISPONÍVEL');
      this._dom.setText('regSubMtproto', loggedIn ? '● TLS 1.3 ATIVO' : '● DESCONECTADO');
      this._dom.setText('regSubDpapi', state.vault.canRemember ? '● TPM / DPAPI ISOLADO' : '● INDISPONÍVEL');
    }
  }
}
