// TypeScript (Browser), renderer/modules/drive-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  export class DriveView {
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
      this._dom.byId('btnMount')!.onclick = () => this._mount();
      this._dom.byId('btnOpenDrive')!.onclick = () => this._ipc.raw.abrirUnidade();
      this._dom.byId('btnInstallWinfsp')!.onclick = () => this._installWinfsp();
      this._dom.byId('btnGoTransfers')?.addEventListener('click', () => {
        const btn = this._dom.query('.nav[data-tela="transferencias"]');
        if (btn) (btn as HTMLElement).click();
      });
      this._dom.byId('btnUnmount')!.onclick = () => this._ipc.call(this._dom.byId('btnUnmount'), 'desmontar');
      this._dom.byId('driveLetterSelect')!.addEventListener('focus', () => this._ipc.raw.letras());
      this._dom.byId('btnVerifyIntegrity')!.onclick = () => this._verifyIntegrity();
      this._dom.byId('btnCloseIntegrityDetails')?.addEventListener('click', () => this._closeIntegrityDetails());
      this._dom.byId('btnCloseIntegrityDetailsFooter')?.addEventListener('click', () => this._closeIntegrityDetails());
    }

    render(state: RendererState): void {
      const loggedIn = this._store.isLoggedIn(state);
      const vaultStatus: string = (state.vault && state.vault.status) || 'sem-cofre';
      const canMount = loggedIn && vaultStatus === 'desbloqueado';
      const mounted = state.mounted;
      const mounting = Boolean(state.mounting) && !mounted;
      const appName = (state.brand && state.brand.appName) || 'TeleVault';

      this._renderHero(state, mounted, mounting, loggedIn, vaultStatus, canMount, appName);
      this._renderMountOverlay(state, mounting);
      this._renderLetters(state);
      this._renderKpis(state, mounted);
      if (state.integrity) this._renderIntegrity(state.integrity);
    }

    private _renderMountOverlay(state: RendererState, mounting: boolean): void {
      this._dom.toggleHidden('mountOverlay', !mounting);
      if (!mounting) return;
      if (this._isNativeMode(state, state.mounted)) {
        this._dom.setText('mountOverlayTitle', 'Conectando pasta sincronizada...');
        return;
      }
      const letter = state.letter || 'T';
      this._dom.setText('mountOverlayTitle', `Montando unidade ${letter}:...`);
    }

    private _isNativeMode(state: RendererState, mounted: MountedInfo | null | undefined): boolean {
      if (mounted) return mounted.mode === 'cfapi';
      return state.mountMode === 'cfapi';
    }

    private _resolveStatusText(state: RendererState, mounted: MountedInfo | null | undefined, mounting: boolean): string {
      if (mounted) {
        return mounted.mode === 'cfapi' ? 'Sincronizado (Nativo)' : `Montado em ${mounted.letter}:\\`;
      }
      if (!mounting) return 'Desmontado';
      if (this._isNativeMode(state, mounted)) return 'Conectando pasta nativa...';
      return `Montando ${state.letter || 'T'}:...`;
    }

    private _renderHero(state: RendererState, mounted: MountedInfo | null | undefined, mounting: boolean, loggedIn: boolean, vaultStatus: string, canMount: boolean, appName: string): void {
      const nativeMode = this._isNativeMode(state, mounted);
      this._dom.byId('driveHero')!.classList.toggle('mounted', !!mounted);
      this._dom.setText('driveTitle', `${appName} Virtual Drive`);
      this._dom.toggleHidden('driveStatusDot', !mounted);
      this._dom.setText('driveStatusTxt', this._resolveStatusText(state, mounted, mounting));
      this._dom.setText('driveSub', this._buildSubtitle(mounted, mounting, loggedIn, vaultStatus));
      this._dom.setText('driveUsageVal', Formatters.bytes(state.stats.bytes));
      this._toggleHeroButtons(mounted, mounting, canMount, !!state.winfsp, nativeMode);
    }

    private _buildSubtitle(mounted: MountedInfo | null | undefined, mounting: boolean, loggedIn: boolean, vaultStatus: string): string {
      if (mounted) {
        if (mounted.mode === 'cfapi') {
          return 'Pasta sincronizada no Windows Explorer via Cloud Files';
        }
        return 'Unidade virtual montada em espaço de usuário via driver WinFsp';
      }
      if (mounting) return 'Preparando cache VFS e inicializando a unidade virtual...';
      if (!loggedIn) return 'Desconectado';
      const messages: Record<string, string> = {
        'sem-cofre': 'Crie o cofre com senha mestra para montar',
        bloqueado: 'Cofre bloqueado — desbloqueie para montar',
      };
      return messages[vaultStatus] || 'Pronto para montar';
    }

    private _resolveReadyIoLabel(mounted: MountedInfo | null | undefined, mounting: boolean, nativeMode: boolean): string {
      if (mounted) return 'Pronto para I/O';
      if (!mounting) return 'Aguardando montagem';
      return nativeMode ? 'Conectando...' : 'Montando...';
    }

    private _toggleHeroButtons(mounted: MountedInfo | null | undefined, mounting: boolean, canMount: boolean, hasWinfsp: boolean, nativeMode: boolean): void {
      const btnMount = this._dom.byId<HTMLButtonElement>('btnMount');
      this._dom.toggleHidden('btnMount', !!mounted);
      if (btnMount) btnMount.disabled = !canMount || mounting;
      this._dom.toggleHidden('btnOpenDrive', !mounted);
      this._dom.toggleHidden('btnUnmount', !mounted);
      this._dom.setText('pillReadyIo', this._resolveReadyIoLabel(mounted, mounting, nativeMode));
      const select = this._dom.byId<HTMLSelectElement>('driveLetterSelect');
      if (select) select.disabled = !!mounted || !canMount || mounting || nativeMode;
      this._dom.toggleHidden('driveLetterLabel', nativeMode);
      this._dom.toggleHidden('driveLetterSelectWrap', nativeMode);
      this._dom.toggleHidden('winfspNotice', hasWinfsp || nativeMode);
    }

    private _renderLetters(state: RendererState): void {
      const sel = this._dom.byId<HTMLSelectElement>('driveLetterSelect');
      if (!sel) return;
      const letters = state.freeLetters && state.freeLetters.length ? state.freeLetters : [state.letter || 'T'];
      const current = sel.value;
      const signature = letters.join();
      if (sel.dataset.l !== signature) {
        this._populateLetterOptions(sel, letters, signature);
      }
      sel.value = this._pickLetterValue(letters, current, state.letter);
    }

    private _populateLetterOptions(sel: HTMLSelectElement, letters: string[], signature: string): void {
      const frag = document.createDocumentFragment();
      for (const letter of letters) {
        const opt = document.createElement('option');
        opt.value = letter;
        opt.textContent = `${letter}:`;
        frag.appendChild(opt);
      }
      sel.replaceChildren(frag);
      sel.dataset.l = signature;
    }

    private _pickLetterValue(letters: string[], current: string, fallback: string | undefined): string {
      if (letters.includes(current)) return current;
      if (fallback && letters.includes(fallback)) return fallback;
      return letters[letters.length - 1] || '';
    }

    private _resolveModeLabel(state: RendererState, mounted: MountedInfo | null | undefined): string {
      if (mounted) {
        return mounted.mode === 'cfapi' ? 'Nativo' : 'WinFsp';
      }
      if (state.mountMode === 'cfapi') return 'Nativo';
      return state.winfsp ? 'WinFsp' : 'Nativo';
    }

    private _resolvePartitionLabel(state: RendererState, mounted: MountedInfo | null | undefined): string {
      if (this._isNativeMode(state, mounted)) {
        return 'TeleVault Drive';
      }
      const letter = (mounted && mounted.letter) || state.letter || 'T';
      return `PARTIÇÃO ${letter}:\\WINFSP`;
    }

    private _renderKpis(state: RendererState, mounted: MountedInfo | null | undefined): void {
      const telemetry = state.telemetry || {};
      const nativeMode = this._isNativeMode(state, mounted);
      this._dom.setText('subLblCache', `Cache Local: ${Formatters.bytes(telemetry.cacheUsedBytes || 0)} / ${Formatters.bytes(telemetry.cacheMaxBytes || 0)}`);
      this._dom.setText('subLblDc', `Telegram Data Center: ${telemetry.dcLabel || 'Desconectado'}`);
      this._dom.setText('nFiles', state.stats.files.toLocaleString('pt-BR'));
      this._dom.setText('kpiRootFolders', `Em ${state.stats.dirs.toLocaleString('pt-BR')} diretórios raiz`);
      this._dom.setText('nFolders', state.stats.dirs.toLocaleString('pt-BR'));
      this._dom.setText('kpiMaxDepth', `${telemetry.maxFolderDepth || 0} níveis`);
      const parts = Formatters.byteParts(state.stats.bytes);
      this._dom.setText('nUsageNum', parts.num);
      this._dom.setText('nUsageUnit', parts.unit);
      this._dom.setText('nMountMode', this._resolveModeLabel(state, mounted));
      this._dom.toggleHidden('pillDriverDot', !state.winfsp && !mounted && !nativeMode);
      this._dom.setText('pillDriverTxt', telemetry.pingMs != null ? `${telemetry.pingMs}ms` : (mounted ? 'Ativo' : 'Pronto'));
      this._dom.setText('kpiChannelSummary', state.channel ? state.channel.title : 'TeleVault Storage');
      this._dom.setText('channelName', state.channel ? state.channel.title : 'TeleVault Storage');
      this._dom.setText('optChannelUsage', `${Formatters.bytes(state.stats.bytes)} utilizados`);
      this._dom.setText('optPartitionLabel', this._resolvePartitionLabel(state, mounted));
      this._renderAllocationBar(telemetry);
    }

    /**
     * Fills the allocation bar. It is a cache-pressure gauge, not a quota:
     * Telegram storage is unbounded, so the only real limit is how full the
     * local VFS cache is. The element existed but nothing ever wrote to it.
     */
    private _renderAllocationBar(t: TelemetryState): void {
      const bar = this._dom.byId('driveBar');
      if (!bar) return;
      const used = typeof t.cacheUsedBytes === 'number' ? t.cacheUsedBytes : 0;
      const max = typeof t.cacheMaxBytes === 'number' ? t.cacheMaxBytes : 0;
      const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((used / max) * 100))) : 0;
      bar.style.width = `${pct}%`;
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(pct));
      bar.setAttribute('aria-label', `Uso do cache local: ${pct}%`);
    }

    private _renderIntegrity(ev: IntegrityResult | null | undefined): void {
      const el = this._dom.byId('integrityResult');
      if (!el) return;
      if (!ev) {
        el.classList.add('hidden');
        return;
      }
      el.classList.remove('hidden');
      const time = ev.checkedAt ? ` (${new Date(ev.checkedAt).toLocaleTimeString('pt-BR')})` : '';
      const total = typeof ev.total === 'number' ? ` · ${ev.total} item(ns)` : '';
      const root = ev.rootHash ? ` · Raiz ${String(ev.rootHash).slice(0, 12)}...` : '';
      el.textContent = `${ev.ok ? '✓ Integridade verificada' : '✗ Divergência detectada'}${total}${root}${time}`;
    }

    private _resolveMountToast(response: RendererState | boolean, fallbackLetter: string): string {
      if (typeof response !== 'object' || !response) {
        return fallbackLetter ? `Unidade montada em ${fallbackLetter}:` : 'Unidade montada.';
      }
      if (this._isNativeMode(response, response.mounted)) {
        return 'TeleVault conectado ao Windows Explorer.';
      }
      const letter = response.mounted?.letter || fallbackLetter;
      return letter ? `Unidade montada em ${letter}:` : 'Unidade montada.';
    }

    private async _mount(): Promise<void> {
      const letter = this._dom.byId<HTMLSelectElement>('driveLetterSelect')?.value || '';
      const response = await this._ipc.call<RendererState | boolean>(this._dom.byId('btnMount'), 'montar', letter);
      if (!response) return;
      this._toast.show(this._resolveMountToast(response, letter));
    }

    private async _installWinfsp(): Promise<void> {
      this._toast.show('Instalando o WinFsp... confirme a permissão do Windows.');
      const ok = await this._ipc.call(this._dom.byId('btnInstallWinfsp'), 'instalarWinfsp');
      if (ok) this._toast.show('WinFsp instalado! A unidade agora aceita arquivos de qualquer tamanho.');
    }

    private _closeIntegrityDetails(): void {
      this._dom.byId<HTMLDialogElement>('integrity-details-dialog')?.close();
    }

    private _showIntegrityDetails(result: IntegrityResult): void {
      const dialog = this._dom.byId<HTMLDialogElement>('integrity-details-dialog');
      const list = this._dom.byId<HTMLUListElement>('integrity-details-list');
      if (!dialog || !list) return;

      list.replaceChildren();
      for (const error of result.errors || []) {
        const item = document.createElement('li');
        item.className = 'integrity-detail-item';
        const path = document.createElement('code');
        path.className = 'integrity-detail-path';
        path.textContent = error.path || 'Caminho não informado';
        const reason = document.createElement('p');
        reason.className = 'integrity-detail-reason';
        reason.textContent = error.reason || 'A verificação identificou uma inconsistência sem descrição.';
        item.append(path, reason);
        if (typeof error.msgId === 'number') {
          const messageId = document.createElement('small');
          messageId.className = 'integrity-detail-meta';
          messageId.textContent = `ID da mensagem no Telegram: ${error.msgId}`;
          item.appendChild(messageId);
        }
        list.appendChild(item);
      }

      if (!dialog.open) dialog.showModal();
    }

    private async _verifyIntegrity(): Promise<void> {
      const res = await this._ipc.call<IntegrityResult>(this._dom.byId('btnVerifyIntegrity'), 'verificarIntegridade', {});
      if (!res) return;
      this._renderIntegrity(res);
      if (!res.ok) this._showIntegrityDetails(res);
      this._toast.show(res.ok ? 'Integridade verificada com sucesso.' : 'Divergência encontrada na verificação!', !res.ok);
    }
  }
}