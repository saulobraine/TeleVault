// TypeScript (Browser), renderer/modules/options-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  // Campo da tela de calibragem -> chave de `config.tuning`. `def` fica na
  // unidade do input; `scale` converte input<->config (ex.: minutos -> ms).
  interface TuningFieldSpec {
    id: string;
    key: string;
    def: number;
    scale?: number;
  }

  interface BotPoolOptionsPayload extends OptionsPayload {
    botTokenCount?: number;
    botTokensMasked?: string[];
    botTokens?: string[];
  }

  interface BotPoolSaveResponse extends SaveOptionsResponse {
    botTokenCount?: number;
    botTokensMasked?: string[];
  }

  export class OptionsView {
    private static readonly TUNING_FIELDS: TuningFieldSpec[] = [
      { id: 'optLanes', key: 'uploadLanes', def: 2 },
      { id: 'optPartSize', key: 'partSizeKib', def: 512 },
      { id: 'optMinInterval', key: 'minIntervalMs', def: 170 },
      { id: 'optStartInterval', key: 'startIntervalMs', def: 250 },
      { id: 'optMaxInterval', key: 'maxIntervalMs', def: 1000 },
      { id: 'optFloodInterval', key: 'floodIntervalMs', def: 250 },
      { id: 'optFloodMargin', key: 'floodMarginMs', def: 2500 },
      { id: 'optJitter', key: 'jitterMs', def: 100 },
      { id: 'optCooldown', key: 'cooldownMs', def: 5000 },
      { id: 'optIncreaseFactor', key: 'increaseFactor', def: 2 },
      { id: 'optDecayFactor', key: 'decayFactor', def: 0.85 },
      { id: 'optDecayEvery', key: 'decayEvery', def: 6 },
      { id: 'optReadParallelism', key: 'readParallelism', def: 4 },
      { id: 'optMsgCacheTtl', key: 'msgCacheTtlMs', def: 30, scale: 60000 },
      { id: 'optPrewarmWorkers', key: 'prewarmWorkers', def: 3 },
      { id: 'optPrewarmMaxFiles', key: 'prewarmMaxFiles', def: 300 },
      { id: 'optPrewarmMaxQueue', key: 'prewarmMaxQueue', def: 600 },
      { id: 'optPrewarmBatch', key: 'prewarmBatch', def: 100 },
    ];

    // Presets partem dos defaults e sobrescrevem os ajustes do perfil (spec Perfil).
    private static readonly PROFILES: Record<string, Record<string, number>> = {
      conservador: { uploadLanes: 1, minIntervalMs: 600, prewarmWorkers: 1, prewarmBatch: 25 },
      padrao: {},
      agressivo: { uploadLanes: 4, minIntervalMs: 170, prewarmWorkers: 3, prewarmBatch: 100 },
    };

    private static readonly TUNING_GROUPS: Record<string, string[]> = {
      envio: ['optLanes', 'optPartSize'],
      cadencia: [
        'optMinInterval', 'optStartInterval', 'optMaxInterval', 'optFloodInterval', 'optFloodMargin',
        'optJitter', 'optCooldown', 'optIncreaseFactor', 'optDecayFactor', 'optDecayEvery',
      ],
      leitura: ['optReadParallelism', 'optMsgCacheTtl'],
      prewarm: ['optPrewarmWorkers', 'optPrewarmMaxFiles', 'optPrewarmMaxQueue', 'optPrewarmBatch'],
    };

    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _onLogout: (() => void) | undefined;
    private _reqSeq: number;
    private _autoSaveTimer: ReturnType<typeof setTimeout> | null;
    private _loaded: boolean;
    private _mountMode = 'rclone';
    private _partSizeMib = 20;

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

    private _applyLoadedOptions(opts: BotPoolOptionsPayload): void {
      this._dom.byId<HTMLInputElement>('optAutoMount')!.checked = !!opts.autoMount;
      this._dom.byId<HTMLInputElement>('optAutoStart')!.checked = !!opts.autoStart;
      this._updateAutoStartNotice(opts.autoStartBloqueadoPeloWindows === true);
      this._dom.byId<HTMLInputElement>('optThumbnails')!.checked = !!opts.miniaturas;
      this._updateCacheVisual(opts.cacheSizeGB);
      const transfers = OptionsView.clampTransfers(opts.transfersSimultaneas);
      this._dom.byId<HTMLInputElement>('optTransfers')!.value = String(transfers);
      this._updateTransfersFloodNotice(transfers);
      this._applyMountMode(opts.modoMontagem, opts.syncRootPath);
      this._applyPartSize(opts.partSizeMib);
      this._applyTuning(opts.tuning);
      this._applyBotTokensStatus(opts.botTokenCount, opts.botTokensMasked);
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

    /** 1 MB to 2048 MB; each logical part maps to one Telegram message. */
    private _applyPartSize(mib: number | undefined): void {
      const value = OptionsView.clampPartSizeMib(mib);
      this._partSizeMib = value;
      const slider = this._dom.byId<HTMLInputElement>('optPartMib');
      if (slider) slider.value = String(value);
      this._dom.setText('optPartMibValue', OptionsView.formatPartSizeMib(value));
      this._dom.byId('optPartMibSeg')?.querySelectorAll<HTMLButtonElement>('[data-part-mib]').forEach((btn) => {
        const active = Number(btn.dataset.partMib) === value;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }

    private _applyMountMode(mode: string | undefined, syncRootPath: string | undefined): void {
      const normalized = mode === 'cfapi' ? 'cfapi' : 'rclone';
      const seg = this._dom.byId('optMountModeSeg');
      seg?.querySelectorAll<HTMLButtonElement>('[data-mount-mode]').forEach((btn) => {
        const active = btn.dataset.mountMode === normalized;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      this._mountMode = normalized;
      const input = this._dom.byId<HTMLInputElement>('optSyncRootPath');
      if (input && typeof syncRootPath === 'string') input.value = syncRootPath;
      this._dom.byId('optSyncRootRow')?.classList.toggle('hidden', normalized !== 'cfapi');
    }

    private async _pickSyncRoot(): Promise<void> {
      const res = await this._ipc.call<{ path?: string }>(this._dom.byId('btnPickSyncRoot'), 'escolherSyncRoot');
      if (!res || typeof res.path !== 'string') return;
      const input = this._dom.byId<HTMLInputElement>('optSyncRootPath');
      if (input) input.value = res.path;
      this.saveCurrent({ silent: true });
    }

    private _renderThumbnailInfo(state: RendererState): void {
      const mi = state.miniaturas;
      this._dom.setText('infoThumbnails', this._formatThumbnailText(mi, state.mounted));
      const previewText = state.previas
        ? `Em uso: ${Formatters.bytes(state.previas.bytes)} (${state.previas.arquivos.toLocaleString('pt-BR')} prévias)`
        : (state.dataDir || 'Dados locais gerenciados automaticamente');
      this._dom.setText('infoPreviews', previewText);
      if (state.previas) this._dom.setText('badgeCacheUsage', Formatters.bytes(state.previas.bytes));
    }

    private _formatThumbnailText(mi: ThumbnailsInfo | undefined, mounted: MountedInfo | null | undefined): string {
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

    /** Preenche os campos de calibragem a partir de `opts.tuning` sem resetar valores ausentes. */
    private _applyTuning(tuning: Record<string, unknown> | undefined): void {
      if (!tuning || typeof tuning !== 'object') return;
      for (const field of OptionsView.TUNING_FIELDS) {
        const el = this._dom.byId<HTMLInputElement>(field.id);
        if (!el) continue;
        const rawValue = tuning[field.key];
        if (rawValue === undefined || rawValue === null || rawValue === '') continue;
        const raw = Number(rawValue);
        if (!Number.isFinite(raw)) continue;
        const value = field.scale ? raw / field.scale : raw;
        el.value = OptionsView._formatNum(value);
      }
    }

    /** Monta o objeto `config.tuning` a partir dos campos (unidades convertidas). */
    private _readTuning(): Record<string, number> {
      const out: Record<string, number> = {};
      for (const field of OptionsView.TUNING_FIELDS) {
        const el = this._dom.byId<HTMLInputElement>(field.id);
        const raw = el ? Number(el.value) : NaN;
        const value = Number.isFinite(raw) ? raw : field.def;
        out[field.key] = field.scale ? value * field.scale : value;
      }
      return out;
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
        if (el) el.addEventListener('change', () => this.saveCurrent({ silent: true }));
      }
    }

    // Mirrors src/tuning.ts: 512 KiB was the ceiling and made files above
    // ~2 GB unuploadable (Telegram caps at 4000 parts per file).
    private static readonly VALID_PART_SIZES_KIB: readonly number[] = [64, 128, 256, 512, 1024, 2048];

    private _stepTuning(btn: HTMLButtonElement): void {
      const id = btn.dataset.target;
      const step = Number(btn.dataset.step);
      if (!id || !Number.isFinite(step)) return;
      const inp = this._dom.byId<HTMLInputElement>(id);
      if (!inp) return;
      const field = OptionsView.TUNING_FIELDS.find((f) => f.id === id);
      const current = Number(inp.value);
      const base = Number.isFinite(current) ? current : (field ? field.def : 0);
      const next = id === 'optPartSize'
        ? this._stepPartSizeValue(base, step)
        : this._stepClampedNumericValue(inp, base, step);
      inp.value = OptionsView._formatNum(next);
      this.saveCurrent({ silent: true });
    }

    private _stepPartSizeValue(base: number, step: number): number {
      const sizes = OptionsView.VALID_PART_SIZES_KIB;
      let idx = sizes.findIndex((s) => s >= base);
      if (idx === -1) idx = sizes.length - 1;
      if (sizes[idx] > base && step < 0) idx = Math.max(0, idx - 1);
      const targetIdx = Math.max(0, Math.min(sizes.length - 1, idx + (step > 0 ? 1 : -1)));
      return sizes[targetIdx];
    }

    private _stepClampedNumericValue(inp: HTMLInputElement, base: number, step: number): number {
      const min = Number(inp.min);
      const max = Number(inp.max);
      let next = base + step;
      if (Number.isFinite(min)) next = Math.max(min, next);
      if (Number.isFinite(max)) next = Math.min(max, next);
      return next;
    }

    private _applyProfile(name: string): void {
      const overrides = OptionsView.PROFILES[name];
      if (!overrides) return;
      for (const field of OptionsView.TUNING_FIELDS) {
        const el = this._dom.byId<HTMLInputElement>(field.id);
        if (!el) continue;
        const inputValue = field.key in overrides
          ? (field.scale ? overrides[field.key] / field.scale : overrides[field.key])
          : field.def;
        el.value = OptionsView._formatNum(inputValue);
      }
      for (const el of this._dom.queryAll('#optProfile .calib-profile-btn')) {
        const active = (el as HTMLElement).dataset.profile === name;
        el.classList.toggle('active', active);
        el.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      this.saveCurrent({ silent: true });
    }

    private _resetTuningGroup(group: string): void {
      const ids = OptionsView.TUNING_GROUPS[group];
      if (!ids) return;
      for (const id of ids) {
        const field = OptionsView.TUNING_FIELDS.find((f) => f.id === id);
        const el = this._dom.byId<HTMLInputElement>(id);
        if (!el || !field) continue;
        el.value = OptionsView._formatNum(field.def);
      }
      this.saveCurrent({ silent: true });
    }

    private static _formatNum(value: number): string {
      if (!Number.isFinite(value)) return '';
      return String(Number(value.toFixed(4)));
    }

    private _readFormPayload(transfersSimultaneas: number, tuning: Record<string, number>): OptionsPayload {
      const syncRootInput = this._dom.byId<HTMLInputElement>('optSyncRootPath');
      return {
        autoMount: this._dom.byId<HTMLInputElement>('optAutoMount')!.checked,
        autoStart: this._dom.byId<HTMLInputElement>('optAutoStart')!.checked,
        cacheSizeGB: Math.max(1, Math.min(500, Number(this._dom.byId<HTMLInputElement>('optCache')!.value) || 10)),
        miniaturas: this._dom.byId<HTMLInputElement>('optThumbnails')!.checked,
        transfersSimultaneas,
        modoMontagem: this._mountMode,
        partSizeMib: this._partSizeMib,
        syncRootPath: syncRootInput ? syncRootInput.value.trim() : undefined,
        tuning,
      };
    }

    private _bindBotTokenControls(): void {
      const saveBtn = this._dom.byId<HTMLElement>('btnSaveBotTokens');
      const clearBtn = this._dom.byId<HTMLElement>('btnClearBotTokens');
      if (saveBtn) {
        saveBtn.addEventListener('click', () => {
          const input = this._dom.byId<HTMLTextAreaElement>('optBotTokens');
          const tokens = OptionsView.parseBotTokens(input ? input.value : '');
          if (tokens.length === 0) {
            this._toast.show('Informe ao menos um token ou use Limpar tokens.');
            return;
          }
          this._saveBotTokens(saveBtn, tokens, 'Tokens de bots salvos.');
        });
      }
      if (clearBtn) {
        clearBtn.addEventListener('click', () => this._saveBotTokens(clearBtn, [], 'Tokens de bots removidos.'));
      }
    }

    private async _saveBotTokens(btn: HTMLElement, tokens: string[], message: string): Promise<void> {
      this._clearAutoSaveTimer();
      const seq = ++this._reqSeq;
      const transfers = OptionsView.clampTransfers(this._dom.byId<HTMLInputElement>('optTransfers')!.value);
      const payload: BotPoolOptionsPayload = {
        ...this._readFormPayload(transfers, this._readTuning()),
        botTokens: tokens,
      };
      const res = await this._ipc.call<BotPoolSaveResponse>(btn, 'salvarOpcoes', payload);
      this._applySaveResponse(res, seq);
      if (!res) return;
      const input = this._dom.byId<HTMLTextAreaElement>('optBotTokens');
      if (input) input.value = '';
      this._toast.show(message);
    }

    private _applyBotTokensStatus(count: number | undefined, masked: string[] | undefined): void {
      const safeCount = Math.max(0, Number(count) || 0);
      const list = Array.isArray(masked) ? masked : [];
      this._dom.setText('optBotTokensBadge', safeCount === 1 ? '1 bot' : `${safeCount} bots`);
      const statusText = safeCount === 0
        ? 'Nenhum bot configurado'
        : `${safeCount} configurado(s): ${list.join(', ')}`;
      this._dom.setText('optBotTokensStatus', statusText);
      const input = this._dom.byId<HTMLTextAreaElement>('optBotTokens');
      if (!input) return;
      input.value = '';
      input.placeholder = safeCount > 0
        ? 'Tokens salvos e protegidos (cole novos para substituir)'
        : '123456789:ABC... (um por linha ou separados por vírgula)';
    }

    private _applySaveResponse(res: BotPoolSaveResponse | null, seq: number): void {
      if (!res || typeof res !== 'object' || seq !== this._reqSeq) return;
      if (typeof res.autoStart === 'boolean') this._dom.byId<HTMLInputElement>('optAutoStart')!.checked = res.autoStart;
      if ('autoStartBloqueadoPeloWindows' in res) {
        this._updateAutoStartNotice(res.autoStartBloqueadoPeloWindows === true);
      }
      if (res.tuning && typeof res.tuning === 'object') {
        this._applyTuning(res.tuning);
      }
      if ('botTokenCount' in res || 'botTokensMasked' in res) {
        this._applyBotTokensStatus(res.botTokenCount, res.botTokensMasked);
      }
    }

    private _updateCacheVisual(gb: number | undefined): void {
      const value = Math.max(1, Math.min(500, Number(gb) || 10));
      const pct = Math.min(100, Math.max(2, Math.round((value / 50) * 100)));
      this._dom.byId<HTMLInputElement>('optCache')!.value = String(value);
      this._dom.setText('optCacheAllocated', `${value.toFixed(1)} GB`);
      this._dom.setText('optCachePct', `${pct}%`);
      const bar = this._dom.byId('optCacheBar');
      if (bar) bar.style.width = `${pct}%`;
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
      const parsed = Number(value);
      const base = Number.isFinite(parsed) && parsed !== 0 ? parsed : 4;
      return Math.max(1, Math.min(100, Math.round(base)));
    }

    static clampPartSizeMib(value: number | string | undefined | null): number {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 1) return 20;
      return Math.min(2048, Math.round(parsed));
    }

    static formatPartSizeMib(mib: number): string {
      if (mib < 1024) return `${mib} MB`;
      const decimals = mib % 1024 === 0 ? 1 : 2;
      return `${mib} MB (${(mib / 1024).toFixed(decimals)} GB)`;
    }

    static parseBotTokens(raw: string | undefined | null): string[] {
      if (typeof raw !== 'string') return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const part of raw.split(/[\r\n,]+/)) {
        const token = part.trim();
        if (!token || seen.has(token)) continue;
        seen.add(token);
        out.push(token);
      }
      return out;
    }
  }
}