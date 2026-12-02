// JavaScript (Browser), renderer/modules/brand-view.js, TeleVault Renderer
(function initBrandViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});
  const { Formatters } = UI;

  class BrandView {
    constructor(dom) {
      this._dom = dom;
    }

    render(state) {
      this._applyBrand(state.brand, state.appVersion);
      this._renderUser(state);
      this._renderBars(state);
      this._renderSubsystemBadges(state);
    }

    _applyBrand(brand, appVersion) {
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

    _applyRuntimeFooterBrand(brand, ver) {
      const upperName = String(brand.appName || 'TeleVault').toUpperCase();
      const slugUpper = String(brand.appName || 'TELEVAULT').replace(/[^a-z0-9]+/gi, '').toUpperCase();
      this._dom.setText('optionsRuntimeMeta', ver ? `${upperName} RUNTIME DESKTOP / v${ver}` : `${upperName} RUNTIME DESKTOP`);
      this._dom.setText('optionsConsolePipe', `CONSOLE RPC: IPC_LOCAL_PIPE://${slugUpper}`);
    }

    _renderUser(state) {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      const label = state.user ? (state.user.name || state.user.phone) : 'Não conectado';
      this._renderSidebarUser(label, loggedIn);
      const t = state.telemetry || {};
      this._dom.setText('optAccountUser', label);
      this._dom.setText('optAccountMeta', `ID: ${(state.user && state.user.id) || '—'} · DataCenter: ${t.dcLabel || '—'}`);
      this._dom.setText('optAccountPing', `PING ${t.pingMs != null ? t.pingMs + 'ms' : '—'}`);
    }

    _renderSidebarUser(label, loggedIn) {
      const userEl = this._dom.byId('userInfo');
      if (!userEl) return;
      const bold = document.createElement('b');
      bold.textContent = label;
      const sub = document.createElement('span');
      sub.textContent = loggedIn ? 'Conectado' : 'Aguardando login';
      userEl.replaceChildren(bold, sub);
      const dot = this._dom.byId('userDot');
      if (dot) dot.classList.toggle('off', !loggedIn);
    }

    _renderBars(state) {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      const t = state.telemetry || {};
      const pill = this._dom.byId('titlebarStatusPill');
      if (pill) {
        pill.textContent = loggedIn ? 'TELEGRAM MTPROTO ATIVO' : (state.status === 'reconectando' ? 'RECONECTANDO...' : 'AGUARDANDO LOGIN');
        pill.classList.toggle('offline', !loggedIn);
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

    _renderEngineStateFooter(state, loggedIn) {
      const el = this._dom.byId('optionsEngineState');
      if (!el) return;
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

    _renderSubsystemBadges(state) {
      const loggedIn = state.status === 'conectado' || state.status === 'montado';
      this._dom.setText('regSubWinFsp', state.winfsp ? '● VFS PRONTO' : '● INDISPONÍVEL');
      this._dom.setText('regSubMtproto', loggedIn ? '● TLS 1.3 ATIVO' : '● DESCONECTADO');
      this._dom.setText('regSubDpapi', state.vault && state.vault.canRemember ? '● TPM / DPAPI ISOLADO' : '● INDISPONÍVEL');
    }
  }

  UI.BrandView = BrandView;
})(window);
