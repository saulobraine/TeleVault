// TypeScript (Browser), renderer/modules/options-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  export class OptionsView {
    private static readonly TUNING_FIELDS = OPTIONS_TUNING_FIELDS;
    private static readonly PROFILES = OPTIONS_PROFILES;
    private static readonly TUNING_GROUPS = OPTIONS_TUNING_GROUPS;

    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _onLogout: (() => void) | undefined;
    private _reqSeq: number;
    private _autoSaveTimer: ReturnType<typeof setTimeout> | null;
    private _loaded: boolean;
    private _mountMode = 'rclone';
    private _syncRootPath = '';
    private _partSizeMib = 20;
    private _botRows: BotRepeaterRowState[] = [];

    constructor({ dom, ipc, toast, onLogout }: OptionsViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._onLogout = onLogout;
      this._reqSeq = 0;
      this._autoSaveTimer = null;
      this._loaded = false;
    }

    bind(): void {
      this._bindToggles();
      this._bindCacheControls();
      this._bindTransferControls();
      this._bindTuningControls();
      this._bindMountModeControls();
      this._bindPartSizeControls();
      this._bindBotTokenControls();
      this._bindActionButtons();
    }

    render(state: RendererState): void {
      if (!this._loaded) {
        this._loaded = true;
        this.load();
      }
      this._renderThumbnailInfo(state);
      this._renderCacheTelemetry(state);
    }

    async load(): Promise<void> {
      const seq = ++this._reqSeq;
      const opts = await this._ipc.call<OptionsPayload>(null, 'opcoes');
      if (!opts || seq !== this._reqSeq) return;
      this._applyLoadedOptions(opts);
    }

    private _applyLoadedOptions(opts: OptionsPayload): void {
      this._dom.byId<HTMLInputElement>('optAutoMount')!.checked = !!opts.autoMount;
      this._dom.byId<HTMLInputElement>('optAutoStart')!.checked = !!opts.autoStart;
      this._updateAutoStartNotice(opts.autoStartBloqueadoPeloWindows === true);
      this._dom.byId<HTMLInputElement>('optThumbnails')!.checked = !!opts.miniaturas;
      const prerelease = this._dom.byId<HTMLInputElement>('optPrerelease');
      if (prerelease) prerelease.checked = opts.receberPreRelease === true;
      const autoUpdate = this._dom.byId<HTMLInputElement>('optAutoUpdate');
      if (autoUpdate) {
        autoUpdate.checked = opts.atualizacaoAutomatica !== false;
        this._applyPrereleaseAvailability(autoUpdate.checked);
      }
      this._updateCacheVisual(opts.cacheSizeGB);
      const transfers = OptionsView.clampTransfers(opts.transfersSimultaneas);
      this._dom.byId<HTMLInputElement>('optTransfers')!.value = String(transfers);
      this._updateTransfersFloodNotice(transfers);
      this._applyMountMode(opts.modoMontagem, opts.syncRootPath);
      this._applyPartSize(opts.partSizeMib);
      const tuningWithLimits: Record<string, unknown> = { ...(opts.tuning || {}) };
      if (opts.uploadLimitKibPerSec !== undefined && tuningWithLimits.uploadLimitKibPerSec === undefined) {
        tuningWithLimits.uploadLimitKibPerSec = opts.uploadLimitKibPerSec;
      }
      if (opts.downloadLimitKibPerSec !== undefined && tuningWithLimits.downloadLimitKibPerSec === undefined) {
        tuningWithLimits.downloadLimitKibPerSec = opts.downloadLimitKibPerSec;
      }
      this._applyTuning(tuningWithLimits);
      this._applyBotTokensStatus(opts.botTokenCount, opts.botTokensMasked, opts.bots as MaskedBotEntry[] | undefined);
    }

    /** Native CfApi mode is Windows-only; hide the selector elsewhere. */
    private _bindMountModeControls(): void {
      const seg = this._dom.byId('optMountModeSeg');
      if (!seg) return;
      seg.querySelectorAll<HTMLButtonElement>('[data-mount-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._applyMountMode(btn.dataset.mountMode, undefined);
          this.saveCurrent({ silent: true });
        });
      });
      this._dom.byId('btnPickSyncRoot')?.addEventListener('click', () => this._pickSyncRoot());
    }

    private _bindPartSizeControls(): void {
      const partSlider = this._dom.byId<HTMLInputElement>('optPartMib');
      if (partSlider) {
        partSlider.addEventListener('input', () => {
          this._applyPartSize(Number(partSlider.value));
          this.scheduleAutoSave(300);
        });
        partSlider.addEventListener('change', () => {
          this._applyPartSize(Number(partSlider.value));
          this.saveCurrent({ silent: true });
        });
      }
      this._dom.byId('optPartMibSeg')?.querySelectorAll<HTMLButtonElement>('[data-part-mib]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._applyPartSize(Number(btn.dataset.partMib));
          this.saveCurrent({ silent: true });
        });
      });
    }

    private _applyPartSize(mib: number | undefined): void {
      this._partSizeMib = applyPartSizeToDom(this._dom, mib);
    }

    private _applyMountMode(mode: string | undefined, syncRootPath: string | undefined): void {
      if (typeof syncRootPath === 'string') this._syncRootPath = syncRootPath;
      this._mountMode = applyMountModeToDom(this._dom, mode, syncRootPath);
    }

    private async _pickSyncRoot(): Promise<void> {
      const res = await this._ipc.call<{ path?: string }>(this._dom.byId('btnPickSyncRoot'), 'escolherSyncRoot');
      if (!res || typeof res.path !== 'string') return;
      this._syncRootPath = res.path;
      const input = this._dom.byId<HTMLInputElement>('optSyncRootPath');
      if (input) input.value = 'TeleVault';
      this.saveCurrent({ silent: true });
    }

    private _renderThumbnailInfo(state: RendererState): void {
      this._dom.setText('infoThumbnails', formatThumbnailStatusText(state.miniaturas, state.mounted));
      const previewText = state.previas
        ? `Em uso: ${Formatters.bytes(state.previas.bytes)} (${state.previas.arquivos.toLocaleString('pt-BR')} prévias)`
        : (state.dataDir || 'Dados locais gerenciados automaticamente');
      this._dom.setText('infoPreviews', previewText);
      if (state.previas) this._dom.setText('badgeCacheUsage', Formatters.bytes(state.previas.bytes));
    }

    private _renderCacheTelemetry(state: RendererState): void {
      const freeBytes = state.telemetry && state.telemetry.cacheFreeBytes;
      if (typeof freeBytes !== 'number') return;
      this._dom.setText('optCacheFree', `${Formatters.bytes(freeBytes)} livres`);
    }

    private _bindToggles(): void {
      this._dom.byId('optAutoMount')!.addEventListener('change', () => this.saveCurrent({ silent: true }));
      this._dom.byId('optAutoStart')!.addEventListener('change', () => {
        this._updateAutoStartNotice(false);
        this.saveCurrent({ silent: true });
      });
      this._dom.byId('optThumbnails')!.addEventListener('change', () => this.saveCurrent({ silent: true }));
      this._dom.byId('optPrerelease')?.addEventListener('change', () => this.saveCurrent({ silent: true }));
      this._dom.byId('optAutoUpdate')?.addEventListener('change', () => {
        // No automatic check means no channel to pick: keep the two toggles coherent.
        this._applyPrereleaseAvailability(this._dom.byId<HTMLInputElement>('optAutoUpdate')!.checked);
        this.saveCurrent({ silent: true });
      });
    }

    /** The pre-release channel is meaningless while automatic updates are off. */
    private _applyPrereleaseAvailability(autoUpdateEnabled: boolean): void {
      const prerelease = this._dom.byId<HTMLInputElement>('optPrerelease');
      if (!prerelease) return;
      prerelease.disabled = !autoUpdateEnabled;
      // .switch-row-base.disabled already exists in style.css (opacity + not-allowed).
      prerelease.closest('.switch-row-base')?.classList.toggle('disabled', !autoUpdateEnabled);
    }

    private _bindCacheControls(): void {
      this._dom.byId('btnCacheUp')!.onclick = () => this._stepCache(1);
      this._dom.byId('btnCacheDown')!.onclick = () => this._stepCache(-1);
      this._dom.byId('optCache')!.addEventListener('input', (e) => this._onCacheInput(e));
      this._dom.byId('optCache')!.addEventListener('change', (e) => this._onCacheCommit(e));
    }

    private _stepCache(delta: number): void {
      const current = Number(this._dom.byId<HTMLInputElement>('optCache')!.value) || 10;
      this._updateCacheVisual(current + delta);
      this.saveCurrent({ silent: true });
    }

    private _onCacheInput(event: Event): void {
      const val = Number((event.target as HTMLInputElement).value);
      if (!Number.isFinite(val) || val <= 0) return;
      this._updateCacheVisual(val);
      this.scheduleAutoSave(300);
    }

    private _onCacheCommit(event: Event): void {
      const val = Number((event.target as HTMLInputElement).value);
      if (Number.isFinite(val) && val > 0) this._updateCacheVisual(val);
      this.saveCurrent({ silent: true });
    }

    private _bindTransferControls(): void {
      this._dom.byId('btnTransfMinus')!.onclick = () => this._stepTransfers(-1);
      this._dom.byId('btnTransfPlus')!.onclick = () => this._stepTransfers(1);
      const inp = this._dom.byId<HTMLInputElement>('optTransfers')!;
      inp.addEventListener('input', () => {
        const raw = Number(inp.value);
        this._updateTransfersFloodNotice(Number.isFinite(raw) ? raw : 0);
        if (Number.isFinite(raw) && raw >= 1) this.scheduleAutoSave(400);
      });
      inp.addEventListener('change', () => {
        const transfers = OptionsView.clampTransfers(inp.value);
        inp.value = String(transfers);
        this._updateTransfersFloodNotice(transfers);
        this.saveCurrent({ silent: true });
      });
    }

    private _stepTransfers(delta: number): void {
      const inp = this._dom.byId<HTMLInputElement>('optTransfers')!;
      const current = Number(inp.value) || 4;
      const next = OptionsView.clampTransfers(current + delta);
      inp.value = String(next);
      this._updateTransfersFloodNotice(next);
      this.saveCurrent({ silent: true });
    }

    private _bindActionButtons(): void {
      this._dom.byId('btnSaveOptions')!.onclick = () => this.saveCurrent({ silent: false });
      this._dom.byId('btnBackup')!.onclick = () => this._runBackup();
      this._dom.byId('btnOpenDataDir')!.onclick = () => this._ipc.raw.abrirDados();
      this._dom.byId('btnClearPreviews')!.onclick = () => this._clearCache('btnClearPreviews', 'Cache de carregamento limpo.');
      this._dom.byId('btnClearSyncCache')!.onclick = () => this._clearCache('btnClearSyncCache', 'Cache local limpo.');
      this._dom.byId('btnLogout')!.onclick = () => this._logout();
    }

    private async _runBackup(): Promise<void> {
      if (await this._ipc.call(this._dom.byId('btnBackup'), 'backup')) {
        this._toast.show('Índice salvo no canal.');
      }
    }

    private async _clearCache(buttonId: string, message: string): Promise<void> {
      if (await this._ipc.call(this._dom.byId(buttonId), 'limparPrevias')) {
        this._toast.show(message);
      }
    }

    private async _logout(): Promise<void> {
      if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
      try {
        await this._ipc.call(this._dom.byId('btnLogout'), 'sair');
      } finally {
        if (this._onLogout) this._onLogout();
      }
    }

    scheduleAutoSave(delayMs = 300): void {
      this._clearAutoSaveTimer();
      this._autoSaveTimer = setTimeout(() => {
        this._autoSaveTimer = null;
        this.saveCurrent({ silent: true });
      }, delayMs);
    }

    private _clearAutoSaveTimer(): void {
      if (!this._autoSaveTimer) return;
      clearTimeout(this._autoSaveTimer);
      this._autoSaveTimer = null;
    }

    async saveCurrent({ silent = false }: { silent?: boolean } = {}): Promise<SaveOptionsResponse | null> {
      this._clearAutoSaveTimer();
      const seq = ++this._reqSeq;
      const transfersSimultaneas = OptionsView.clampTransfers(this._dom.byId<HTMLInputElement>('optTransfers')!.value);
      this._dom.byId<HTMLInputElement>('optTransfers')!.value = String(transfersSimultaneas);
      this._updateTransfersFloodNotice(transfersSimultaneas);
      const btn = silent ? null : this._dom.byId('btnSaveOptions');
      const res = await this._ipc.call<SaveOptionsResponse>(btn, 'salvarOpcoes', this._readFormPayload(transfersSimultaneas, this._readTuning()));
      this._applySaveResponse(res, seq);
      if (res && !silent) this._toast.show('Opções salvas.');
      return res;
    }

    private _applyTuning(tuning: Record<string, unknown> | undefined): void {
      applyTuningToDom(this._dom, tuning);
    }

    private _readTuning(): Record<string, number> {
      return readTuningFromDom(this._dom);
    }

    private _bindTuningControls(): void {
      for (const el of this._dom.queryAll('.pm-btn[data-target]')) {
        el.addEventListener('click', () => this._stepTuning(el as HTMLButtonElement));
      }
      for (const el of this._dom.queryAll('#optProfile .calib-profile-btn')) {
        el.addEventListener('click', () => this._applyProfile((el as HTMLElement).dataset.profile || 'padrao'));
      }
      for (const el of this._dom.queryAll('.calib-reset[data-reset-group]')) {
        el.addEventListener('click', () => this._resetTuningGroup((el as HTMLElement).dataset.resetGroup || ''));
      }
      for (const field of OptionsView.TUNING_FIELDS) {
        const el = this._dom.byId<HTMLInputElement>(field.id);
        if (!el) continue;
        if (field.id === 'optUploadLimitKib' || field.id === 'optDownloadLimitKib') {
          el.addEventListener('input', () => {
            updateRateLimitFeedbackInDom(this._dom);
            this.scheduleAutoSave(400);
          });
        }
        el.addEventListener('change', () => {
          if (field.id === 'optPartSize') el.value = String(normalizeOptionsPartSizeKib(el.value));
          updateRateLimitFeedbackInDom(this._dom);
          this.saveCurrent({ silent: true });
        });
      }
    }

    private _stepTuning(btn: HTMLButtonElement): void {
      const id = btn.dataset.target;
      const step = Number(btn.dataset.step);
      if (!id || !Number.isFinite(step)) return;
      const inp = this._dom.byId<HTMLInputElement>(id);
      if (!inp) return;
      const field = OptionsView.TUNING_FIELDS.find((f) => f.id === id);
      const current = Number(inp.value);
      const base = Number.isFinite(current) ? current : (field ? field.def : 0);
      const next = id === 'optPartSize' ? stepPartSizeKibValue(base, step) : stepClampedNumericValue(inp, base, step);
      inp.value = formatTuningNumber(next);
      updateRateLimitFeedbackInDom(this._dom);
      this.saveCurrent({ silent: true });
    }

    private _applyProfile(name: string): void {
      const transfers = OptionsView.clampTransfers(this._dom.byId<HTMLInputElement>('optTransfers')?.value);
      if (applyTuningProfileToDom(this._dom, name, transfers)) this.saveCurrent({ silent: true });
    }

    private _resetTuningGroup(group: string): void {
      const transfers = OptionsView.clampTransfers(this._dom.byId<HTMLInputElement>('optTransfers')?.value);
      if (resetTuningGroupInDom(this._dom, group, transfers)) this.saveCurrent({ silent: true });
    }

    private _readFormPayload(transfersSimultaneas: number, tuning: Record<string, number>): OptionsPayload {
      return {
        autoMount: this._dom.byId<HTMLInputElement>('optAutoMount')!.checked,
        autoStart: this._dom.byId<HTMLInputElement>('optAutoStart')!.checked,
        cacheSizeGB: Math.max(1, Math.min(500, Number(this._dom.byId<HTMLInputElement>('optCache')!.value) || 10)),
        miniaturas: this._dom.byId<HTMLInputElement>('optThumbnails')!.checked,
        receberPreRelease: this._dom.byId<HTMLInputElement>('optPrerelease')?.checked === true,
        atualizacaoAutomatica: this._dom.byId<HTMLInputElement>('optAutoUpdate')?.checked !== false,
        transfersSimultaneas,
        modoMontagem: this._mountMode,
        partSizeMib: this._partSizeMib,
        uploadLimitKibPerSec: tuning.uploadLimitKibPerSec,
        downloadLimitKibPerSec: tuning.downloadLimitKibPerSec,
        syncRootPath: this._syncRootPath,
        tuning,
      };
    }

    private _bindBotTokenControls(): void {
      this._dom.byId<HTMLElement>('btnAddBotRow')?.addEventListener('click', () => {
        this._botRows.push(createEmptyBotRow(this._botRows.length));
        this._renderBotRows();
      });
      const saveBtn = this._dom.byId<HTMLElement>('btnSaveBotTokens');
      const clearBtn = this._dom.byId<HTMLElement>('btnClearBotTokens');
      saveBtn?.addEventListener('click', () => void this._saveBotRepeater(saveBtn, 'Bots salvos.'));
      clearBtn?.addEventListener('click', () => {
        this._botRows = [];
        this._renderBotRows();
        void this._saveBotRepeater(clearBtn, 'Todos os bots removidos.');
      });
    }

    private _renderBotRows(): void {
      renderBotRepeaterList(this._dom, this._botRows, (idx) => {
        this._botRows.splice(idx, 1);
        this._renderBotRows();
      });
    }

    private async _saveBotRepeater(btn: HTMLElement, message: string): Promise<void> {
      this._clearAutoSaveTimer();
      const seq = ++this._reqSeq;
      const transfers = OptionsView.clampTransfers(this._dom.byId<HTMLInputElement>('optTransfers')!.value);
      const bots: BotSubmitEntry[] = this._botRows
        .filter((r) => r.hasToken || r.token.trim().length > 0)
        .map((r) => ({ id: r.id, name: r.name.trim() || 'Bot', token: r.token.trim(), enabled: r.enabled }));
      const payload: OptionsPayload = { ...this._readFormPayload(transfers, this._readTuning()), bots };
      const res = await this._ipc.call<SaveOptionsResponse>(btn, 'salvarOpcoes', payload);
      this._applySaveResponse(res, seq);
      if (res) this._toast.show(message);
    }

    private _applyBotTokensStatus(count: number | undefined, masked: string[] | undefined, bots?: MaskedBotEntry[]): void {
      this._botRows = hydrateBotRepeaterRows(bots, masked);
      this._renderBotRows();
      applyBotRepeaterSummary(this._dom, count, masked, bots);
    }

    private _applySaveResponse(res: SaveOptionsResponse | null, seq: number): void {
      if (!res || typeof res !== 'object' || seq !== this._reqSeq) return;
      if (typeof res.autoStart === 'boolean') this._dom.byId<HTMLInputElement>('optAutoStart')!.checked = res.autoStart;
      if ('autoStartBloqueadoPeloWindows' in res) this._updateAutoStartNotice(res.autoStartBloqueadoPeloWindows === true);
      if (res.tuning && typeof res.tuning === 'object') this._applyTuning(res.tuning);
      if ('botTokenCount' in res || 'botTokensMasked' in res || 'bots' in res) {
        this._applyBotTokensStatus(res.botTokenCount, res.botTokensMasked, res.bots);
      }
    }

    private _updateCacheVisual(gb: number | undefined): void {
      updateCacheVisualInDom(this._dom, gb);
    }

    private _updateAutoStartNotice(blocked: boolean): void {
      const el = this._dom.byId('windowsAutoStartNotice');
      if (!el) return;
      el.textContent = blocked ? 'Desativado pelo Windows' : '';
      el.classList.toggle('hidden', !blocked);
    }

    private _updateTransfersFloodNotice(transfers: number): void {
      const el = this._dom.byId('optTransfersFloodNotice');
      if (!el) return;
      el.classList.toggle('hidden', transfers <= 10);
    }

    static clampTransfers(value: number | string | undefined | null): number {
      return clampOptionsTransfers(value);
    }

    static clampPartSizeMib(value: number | string | undefined | null): number {
      return clampOptionsPartSizeMib(value);
    }

    static formatPartSizeMib(mib: number): string {
      return formatOptionsPartSizeMib(mib);
    }

    static parseBotTokens(raw: string | undefined | null): string[] {
      return parseOptionsBotTokens(raw);
    }
  }
}