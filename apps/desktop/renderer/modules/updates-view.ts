// TypeScript (Browser), renderer/modules/updates-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const UNAVAILABLE_PATTERN = /404|not found|n[ãa]o encontrad|repository|reposit[oó]rio|releases\.atom|no published versions|cannot find latest|latest\.yml/;

  export class UpdatesView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;

    constructor({ dom, ipc, toast, store }: RendererViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
    }

    bind(): void {
      this._dom.byId('btnCheckUpdates')!.onclick = () => this._checkUpdates();
      this._dom.byId('btnInstallUpdate')!.onclick = () => this._ipc.call(this._dom.byId('btnInstallUpdate'), 'installUpdate');
      this._dom.byId('btnTitlebarUpdate')!.onclick = () => this._ipc.call(this._dom.byId('btnTitlebarUpdate'), 'installUpdate');
      this._bindPopover();
    }

    private _bindPopover(): void {
      const wrap = this._dom.query('[data-update-wrap]');
      const trigger = this._dom.query('[data-update-trigger]');
      const popover = this._dom.query('[data-update-popover]');
      if (!wrap || !trigger || !popover) return;
      trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        const isOpen = popover.classList.toggle('hidden') === false;
        trigger.setAttribute('aria-expanded', String(isOpen));
      });
      this._dom.query('[data-update-close]', popover)?.addEventListener('click', () => this._closePopover());
      this._dom.query('[data-update-start]', popover)?.addEventListener('click', () => {
        void this._checkUpdates();
      });
      this._dom.query('[data-update-install]', popover)?.addEventListener('click', () => {
        void this._ipc.call(this._dom.query('[data-update-install]', popover), 'installUpdate');
      });
      document.addEventListener('click', (event) => {
        if (!wrap.contains(event.target as Node)) this._closePopover();
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') this._closePopover();
      });
    }

    private _closePopover(): void {
      const trigger = this._dom.query('[data-update-trigger]');
      const popover = this._dom.query('[data-update-popover]');
      if (popover) popover.classList.add('hidden');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }

    render(state: RendererState): void {
      const status: UpdateStatusState = state.updateStatus || { state: 'idle', version: null, error: null };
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

    private _hideAllUpdateControls(): void {
      this._dom.toggleHidden('cardUpdate', true);
      this._dom.toggleHidden('btnCheckUpdates', true);
      this._dom.toggleHidden('btnInstallUpdate', true);
      this._dom.toggleHidden('btnTitlebarUpdate', true);
    }

    private _applyStatusPresentation(status: UpdateStatusState, currentVer: string, nextVer: string): void {
      const descriptor = this._describeStatus(status, currentVer, nextVer);
      this._dom.setText('updStateTitle', descriptor.title);
      this._dom.setText('updStateDetail', descriptor.detail);
      const badge = this._dom.byId('updStateBadge');
      if (!badge) return;
      badge.className = descriptor.badgeClass;
      badge.textContent = descriptor.badgeText;
    }

    private _describeStatus(status: UpdateStatusState, currentVer: string, nextVer: string): { title: string; detail: string; badgeClass: string; badgeText: string } {
      const table: Record<string, { title: string; detail: string; badgeClass: string; badgeText: string }> = {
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
        disabled: {
          title: 'Atualizações desativadas',
          detail: UpdatesView.shortMessage(status.error, 'Atualizações desativadas neste build.'),
          badgeClass: 'sec-chip',
          badgeText: '● Desativado',
        },
      };
      return table[status.state] || {
        title: 'Atualizado',
        detail: `Você está na versão ${currentVer}.`,
        badgeClass: 'badge-green-sm',
        badgeText: '● Atualizado',
      };
    }

    private _syncActionButtons(status: UpdateStatusState, nextVer: string): void {
      const btnCheck = this._dom.byId<HTMLButtonElement>('btnCheckUpdates');
      if (btnCheck) btnCheck.disabled = status.state === 'checking' || status.state === 'downloading' || status.state === 'disabled';
      const ready = status.state === 'downloaded';
      this._dom.toggleHidden('btnInstallUpdate', !ready);
      this._dom.toggleHidden('btnTitlebarUpdate', !ready);
      if (ready) {
        this._dom.setText('titlebarUpdateLabel', nextVer ? `Reiniciar para atualizar (${nextVer})` : 'Reiniciar para atualizar');
      }
      this._syncPopover(status, nextVer, ready);
    }

    private _syncPopover(status: UpdateStatusState, nextVer: string, ready: boolean): void {
      const currentVer = UpdatesView.formatVersion(this._store.state?.appVersion || this._store.state?.brand?.appVersion) || 'v1.4.0';
      this._dom.setText('updPopVersion', nextVer ? `TeleVault ${nextVer}` : `TeleVault ${currentVer}`);
      this._dom.setText('updPopCurrent', `Atual: ${currentVer}`);
      this._dom.setText('updPopStatus', this._describeStatus(status, currentVer, nextVer).detail);
      this._dom.setText('titlebarUpdateTriggerLabel', nextVer ? `Atualização ${nextVer}` : 'Atualizações');
      const installBtn = this._dom.query('[data-update-install]');
      if (installBtn) installBtn.classList.toggle('hidden', !ready);
    }

    private async _checkUpdates(): Promise<void> {
      const btn = this._dom.byId<HTMLButtonElement>('btnCheckUpdates')!;
      btn.disabled = true;
      this._renderPreviewStatus({ state: 'checking', version: null, error: null });
      const status = await this._fetchUpdateStatus(btn);
      this._renderPreviewStatus(status);
      this._notifyCheckResult(status);
    }

    private async _fetchUpdateStatus(btn: HTMLButtonElement): Promise<UpdateStatusState> {
      try {
        const res = await this._ipc.raw.checkForUpdates();
        if (res && res.ok && res.data) return res.data;
        return { state: 'error', version: null, error: (res && res.error) || 'Falha ao verificar atualizações.' };
      } catch (err) {
        return { state: 'error', version: null, error: 'Erro de comunicação.' };
      } finally {
        btn.disabled = false;
      }
    }

    private _renderPreviewStatus(status: UpdateStatusState): void {
      const state = this._store.state;
      if (!state) return;
      this.render({ ...state, updateStatus: status });
    }

    private _notifyCheckResult(status: UpdateStatusState): void {
      if (UpdatesView.isUnavailable(status)) return;
      if (status.state === 'error') {
        this._toast.show(UpdatesView.shortMessage(status.error), true);
        return;
      }
      if (status.state === 'idle') this._toast.show('Aplicativo já está atualizado.');
    }

    static formatVersion(raw?: string | null): string {
      if (!raw) return '';
      const str = String(raw);
      return str.startsWith('v') ? str : `v${str}`;
    }

    static shortMessage(value: string | null | undefined, fallback = 'Falha ao verificar atualizações.'): string {
      if (typeof value !== 'string') return fallback;
      const clean = value
        .replace(/<[^>]*>/g, ' ')
        .replace(/&[a-z#0-9]{2,10};/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) return fallback;
      if (/(?:https?:\/\/|[a-z]:\\|\\{2})/i.test(clean)) return fallback;
      return clean.length > 200 ? `${clean.slice(0, 197).trimEnd()}...` : clean;
    }

    static isUnavailable(status: UpdateStatusState | null | undefined): boolean {
      if (!status || typeof status !== 'object') return false;
      if (status.state === 'unavailable') return true;
      if (status.state !== 'error') return false;
      const raw = String(status.error == null ? '' : status.error).toLowerCase();
      return UNAVAILABLE_PATTERN.test(raw);
    }
  }
}