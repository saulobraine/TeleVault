// TypeScript (Browser), renderer/modules/transfers-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;
  const RENDER_TICK_MS = 1000;
  const DEFAULT_PART_SIZE_MIB = 20;

  export class TransfersView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _tracker: TransferHistoryTracker;
    private _filter = 'all';
    private _lastRenderMs = 0;
    private _renderTimer: ReturnType<typeof setTimeout> | null = null;
    private _pollInFlight = false;
    private _partSizeMib = DEFAULT_PART_SIZE_MIB;
    private _expandedIds = new Set<string>();
    private _cancellingIds = new Set<string>();

    constructor({ dom, ipc, toast, store }: RendererViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._tracker = new TransferHistoryTracker();
    }

    bind(): void {
      for (const btn of this._dom.queryAll('#filterTabs .filter-tab')) {
        btn.addEventListener('click', () => this._selectFilter(btn));
      }
      this._dom.byId('queueSearch')?.addEventListener('input', () => this._renderImmediate());
      this._dom.byId('clearCompletedBtn')?.addEventListener('click', () => void this._clearHistory());
      this._dom.byId('pauseAllBtn')?.addEventListener('click', () => void this._togglePauseAll());
      const uploadCard = this._dom.byId('sidebarUploadCard') as HTMLElement | null;
      if (uploadCard) {
        const navigate = (): void => this._dom.query('.nav[data-tela="transferencias"]')?.click();
        uploadCard.addEventListener('click', navigate);
        uploadCard.addEventListener('keydown', (event) => {
          const keyboard = event as KeyboardEvent;
          if (keyboard.key !== 'Enter' && keyboard.key !== ' ') return;
          keyboard.preventDefault();
          navigate();
        });
      }
    }

    onStateChange(state: RendererState): void {
      this._partSizeMib = state.partSizeMib || DEFAULT_PART_SIZE_MIB;
      this._syncPauseAllControl(state);
      const changed = this._tracker.track(state.activity, state.transferHistory);
      this._updateSidebarUploadSpeed(state);
      this._scheduleRender(state, changed);
    }

    private _selectFilter(activeBtn: HTMLElement): void {
      for (const btn of this._dom.queryAll('#filterTabs .filter-tab')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      this._filter = activeBtn.dataset.filter || 'all';
      this._renderImmediate();
    }

    private _renderImmediate(): void {
      const state = this._store.state;
      if (state) this._scheduleRender(state, true);
    }

    private async _clearHistory(): Promise<void> {
      if (!confirm('Limpar o histórico de transferências concluídas? Esta ação não pode ser desfeita.')) return;
      const res = await this._ipc.call(this._dom.byId('clearCompletedBtn'), 'limparHistoricoTransferencias');
      if (res === null) return;
      this._tracker.clearLocal();
      this._renderImmediate();
      this._toast.show('Histórico de transferências limpo.');
    }

    private _pausableItems(state: RendererState): TransferActivityItem[] {
      return (state.activity || []).filter((item) => item.id != null);
    }

    private _isAllPaused(items: TransferActivityItem[]): boolean {
      return items.length > 0 && items.every((item) => item.manualPaused === true || item.paused === true || item.status === 'paused');
    }

    private _syncPauseAllControl(state: RendererState): void {
      const btn = this._dom.byId<HTMLButtonElement>('pauseAllBtn');
      if (!btn) return;
      const items = this._pausableItems(state);
      const allPaused = this._isAllPaused(items);
      this._dom.setText('pauseAllLabel', allPaused ? 'Retomar tudo' : 'Pausar tudo');
      const icon = document.getElementById('pauseAllIcon') as SVGSVGElement | null;
      if (icon) {
        icon.replaceChildren();
        if (allPaused) {
          const play = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          play.setAttribute('d', 'M8 5v14l11-7z');
          icon.appendChild(play);
        } else {
          for (const x of [6, 14]) {
            const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            bar.setAttribute('x', String(x));
            bar.setAttribute('y', '4');
            bar.setAttribute('width', '4');
            bar.setAttribute('height', '16');
            icon.appendChild(bar);
          }
        }
      }
      btn.setAttribute('aria-pressed', String(allPaused));
      btn.disabled = items.length === 0;
    }

    private async _togglePauseAll(): Promise<void> {
      const state = this._store.state;
      if (!state) return;
      const items = this._pausableItems(state);
      if (!items.length) return;
      const allPaused = this._isAllPaused(items);
      const method = allPaused ? 'retomarTransferencia' : 'pausarTransferencia';
      let succeeded = 0;
      for (const item of items) {
        const res = await this._ipc.call<{ ok?: boolean }>(null, method, String(item.id));
        if (res && res.ok !== false) succeeded += 1;
      }
      if (succeeded === 0) {
        this._toast.show(allPaused ? 'Não foi possível retomar as transferências.' : 'Não foi possível pausar as transferências.', true);
      }
      if (succeeded > 0 && succeeded < items.length) {
        this._toast.show(allPaused ? 'Algumas transferências não foram retomadas.' : 'Algumas transferências não foram pausadas.', true);
      }
      if (succeeded === items.length) {
        this._toast.show(allPaused ? 'Transferências retomadas.' : 'Transferências pausadas.');
      }
      await this._pollState();
    }

    private _updateSidebarUploadSpeed(state: RendererState): void {
      const card = this._dom.byId('sidebarUploadCard');
      const speedEl = this._dom.byId('sidebarUploadSpeed');
      if (!card || !speedEl) return;
      const uploads = (state.activity || []).filter((a) => /envi|up/i.test(a.type || ''));
      if (!uploads.length) {
        card.classList.add('hidden');
        return;
      }
      const totalBps = uploads.reduce((acc, a) => acc + (Number(a.speedBps) || 0), 0);
      speedEl.textContent = Formatters.speed(totalBps);
      card.classList.remove('hidden');
    }

    private async _pollState(): Promise<void> {
      if (this._pollInFlight) return;
      this._pollInFlight = true;
      try {
        const res = await this._ipc.raw.estado();
        if (res && res.ok && res.data) this._store.setState(res.data);
      } catch {
        // Ignore transient polling failures
      } finally {
        this._pollInFlight = false;
      }
    }

    private _scheduleRender(state: RendererState, immediate: boolean): void {
      const now = Date.now();
      const elapsed = now - this._lastRenderMs;
      if (immediate || elapsed >= RENDER_TICK_MS) {
        this._clearRenderTimer();
        this._lastRenderMs = now;
        this._renderList(state);
        return;
      }
      if (this._renderTimer) return;
      this._renderTimer = setTimeout(() => {
        this._renderTimer = null;
        this._lastRenderMs = Date.now();
        if (this._store.state) this._renderList(this._store.state);
      }, RENDER_TICK_MS - elapsed);
    }

    private _clearRenderTimer(): void {
      if (!this._renderTimer) return;
      clearTimeout(this._renderTimer);
      this._renderTimer = null;
    }

    private _renderList(state: RendererState): void {
      const container = this._dom.byId('activityList');
      if (!container) return;
      const active = state.activity || [];
      const history = this._tracker.mergedHistory(state.transferHistory);
      // P4: aba Uploads = envio real apenas. Criptografia/preparação
      // (encrypting/aguardando-cripto, sem parte de fase 2 ativa) fica fora
      // desta lista, mas segue visível em Todas/default via `active`.
      const uploads = active.filter((a) => isUploadTabItem(a));
      const downloads = active.filter((a) => /baix|down/i.test(a.type || ''));
      const activeErrors = active.filter((a) => this._isTransferError(a));
      const localErrors = typeof this._tracker.errorHistory === 'function' ? this._tracker.errorHistory() : [];
      const seenErrorIds = new Set(activeErrors.map((e) => String(e.id ?? e.name ?? '')));
      const errors = [...activeErrors, ...localErrors.filter((e) => !seenErrorIds.has(String(e.id ?? e.name ?? '')))];
      const paused = active.filter((item) => item.manualPaused === true || item.paused === true || item.status === 'paused');

      this._renderHeaderCounts(state, active, history, uploads, downloads, errors, paused);
      const filtered = this._filterItems(active, history, uploads, downloads, errors, paused);
      if (!filtered.length) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'Nenhuma transferência nesta visualização.';
        container.replaceChildren(empty);
        return;
      }
      this._renderRows(container, filtered, state);
    }

    private _isTransferError(item: TransferActivityItem): boolean {
      if (item.status === 'error' || item.error) return true;
      return Array.isArray(item.partsState) && item.partsState.some((part) => part.status === 'error');
    }

    private _renderHeaderCounts(
      state: RendererState,
      active: TransferActivityItem[],
      history: TransferHistoryEntry[],
      uploads: TransferActivityItem[],
      downloads: TransferActivityItem[],
      errors: TransferActivityItem[],
      paused: TransferActivityItem[],
    ): void {
      // ATIVAS = running work only (enviando !queued, or baixando in progress);
      // aguardando-cripto / queued-PUTs are admitted queue, shown separately.
      const runningActive = active.filter((a) => a.type !== 'enviando' || !a.queued);
      this._dom.setText('nActiveTransfers', `${runningActive.length} ativa${runningActive.length === 1 ? '' : 's'}`);
      // Prefer the full missing-file scan; telemetry is only a pre-scan fallback.
      const missingTotal = state.sync?.faltantesSync?.totalFaltantes;
      const pending = Math.max(0, Number(missingTotal ?? state.telemetry?.pendingSyncCount) || 0);
      this._dom.setText('nPendingSync', `${pending} para sincronizar`);
      this._dom.toggleHidden('pendingSyncPill', pending <= 0);
      this._dom.setText('transfConcurrencyLabel', `${state.transfersSimultaneas || 4} simultâneas`);
      this._dom.setText('ftAll', `Todas (${active.length + history.length})`);
      // Keep active uploads and admitted queued PUTs explicit in the tab badge.
      const activeUploads = uploads.filter((a) => !a.queued).length;
      const queuedUploadItems = uploads.length - activeUploads;
      this._dom.setText('ftUploads', `Uploads (${activeUploads})`);
      this._dom.setText('ftDownloads', `Downloads (${downloads.length})`);
      this._dom.setText('ftCompleted', `Concluídas (${history.length})`);
      this._dom.setText('ftErrors', `Erros (${errors.length})`);
      this._dom.setText('ftPaused', `Pausadas (${paused.length})`);

      const speed = Number(state.telemetry?.transferSpeedBps) || 0;
      this._dom.setText('kpiTransfActive', String(runningActive.length));
      this._dom.setText('kpiTransfSpeed', `${Formatters.bytes(speed)}/s`);
      this._dom.setText('kpiTransfDone', String(history.length));
      this._dom.setText('kpiTransfQueued', String(Math.max(pending, queuedUploadItems)));
    }

    private _filterItems(
      active: TransferActivityItem[],
      history: TransferHistoryEntry[],
      uploads: TransferActivityItem[],
      downloads: TransferActivityItem[],
      errors: TransferActivityItem[],
      paused: TransferActivityItem[],
    ): Array<TransferActivityItem | TransferHistoryEntry> {
      const byTab: Record<string, Array<TransferActivityItem | TransferHistoryEntry>> = {
        all: [...active, ...history.slice().reverse()],
        completed: history.slice().reverse(),
        upload: uploads,
        download: downloads,
        error: errors,
        paused,
      };
      const items = byTab[this._filter] || [];
      const searchEl = this._dom.byId<HTMLInputElement>('queueSearch');
      const query = (searchEl?.value || '').trim().toLowerCase();
      if (!query) return items;
      return items.filter((a) => String(a.name || '').toLowerCase().includes(query) || String(a.path || '').toLowerCase().includes(query));
    }

    // Freeze fix: reconciliação por transferStableKey — nó existente com
    // assinatura igual é reusado (movido, não reconstruído); só linha nova ou
    // alterada é rebuildada. Antes: replaceChildren total a cada tick de 1s.
    private _rowCache = new Map<string, { sig: string; node: HTMLElement }>();

    private static _rowSignature(item: TransferActivityItem | TransferHistoryEntry, partSizeMib: number): string {
      const a = item as TransferActivityItem;
      // QAV P1/P2: error/status/botName/path/queued + resumo de statuses das
      // partes — rótulo segue o estado real no tick seguinte, sem rebuild total.
      const partStatuses = (a.partsState || []).map((p) => p.status || '').join('');
      return `${a.type ?? ''}|${a.phase ?? ''}|${a.done ?? 0}|${a.total ?? 0}|${a.name ?? ''}|${a.path ?? ''}|${a.status ?? ''}|${a.error ?? ''}|${a.botName ?? ''}|${a.queued ? 1 : 0}|${a.paused ? 1 : 0}${a.manualPaused ? 1 : 0}|${a.speedBps ?? 0}|${partStatuses}|${item.doneFlag ? 1 : 0}|${partSizeMib}`;
    }

    private _renderRows(container: HTMLElement, items: Array<TransferActivityItem | TransferHistoryEntry>, state: RendererState): void {
      const activeIds = new Set((state.activity || []).map((item) => String(item.id)));
      const cb: TransferRowCallbacks = {
        driveLetter: state.mounted?.letter || state.letter || 'T',
        partSizeMib: this._partSizeMib,
        isExpanded: (key) => this._expandedIds.has(key),
        onOpenTarget: (method, targetPath) => { const fn = this._ipc.raw[method]; if (fn) void fn(targetPath); },
        onTogglePause: (item, pause) => void this._togglePauseTransfer(item, pause),
        onCancel: (item) => void this._cancelTransfer(item),
        onToggleAccordion: (key, btn) => this._toggleAccordion(key, btn),
        onRetryPart: (item, part) => void this._retryPart(item, part),
        canControl: (item) => item.id != null && activeIds.has(String(item.id)),
      };
      const frag = document.createDocumentFragment();
      const seen = new Set<string>();
      for (const item of items) {
        const key = transferStableKey(item);
        const sig = TransfersView._rowSignature(item, this._partSizeMib);
        seen.add(key);
        const cached = this._rowCache.get(key);
        if (cached && cached.sig === sig) {
          frag.appendChild(cached.node);
          continue;
        }
        const node = item.doneFlag
          ? buildCompletedTransferRow(item as TransferHistoryEntry, cb)
          : buildActiveTransferRow(item as TransferActivityItem, cb);
        this._rowCache.set(key, { sig, node });
        frag.appendChild(node);
      }
      for (const key of [...this._rowCache.keys()]) {
        if (!seen.has(key)) this._rowCache.delete(key);
      }
      container.replaceChildren(frag);
    }

    private _toggleAccordion(key: string, btn: HTMLButtonElement): void {
      const nextExpanded = !this._expandedIds.has(key);
      if (nextExpanded) this._expandedIds.add(key);
      if (!nextExpanded) this._expandedIds.delete(key);
      btn.setAttribute('aria-expanded', String(nextExpanded));
      btn.setAttribute('aria-label', nextExpanded ? 'Recolher partes do arquivo' : 'Expandir partes do arquivo');
      btn.replaceChildren(nextExpanded ? Icons.chevronDown('ico-15') : Icons.chevronRight('ico-15'));
      const panel = btn.closest('.transfer-row')?.querySelector('.transfer-parts-panel');
      if (panel) panel.classList.toggle('hidden', !nextExpanded);
    }

    private async _retryPart(item: TransferActivityItem, part: ResolvedPartItem): Promise<void> {
      if (item.id == null) return;
      const fn = this._ipc.raw.retentarParteTransferencia;
      if (!fn) {
        // Bridge missing: say so instead of a success toast for a no-op.
        this._toast.show('Reenvio de parte não disponível nesta versão.', true);
        return;
      }
      // `_ipc.call` returns null when the handler answers ok:false and shows the
      // handler's own error text inline; only a real success earns the toast.
      const res = await this._ipc.call(null, 'retentarParteTransferencia', String(item.id), part.partIndex);
      if (res === null) {
        this._toast.show('Não foi possível reenviar esta parte.', true);
        return;
      }
      this._toast.show(`Parte ${part.displayNumber} será reenviada.`);
      await this._pollState();
    }

    private async _togglePauseTransfer(item: TransferActivityItem, pause: boolean): Promise<void> {
      if (item.id == null) return;
      const res = await this._ipc.call<{ ok?: boolean }>(null, pause ? 'pausarTransferencia' : 'retomarTransferencia', String(item.id));
      if (!res || res.ok === false) {
        this._toast.show(pause ? 'Não foi possível pausar esta transferência.' : 'Não foi possível retomar esta transferência.', true);
        return;
      }
      this._toast.show(pause ? 'Transferência pausada.' : 'Transferência retomada.');
      await this._pollState();
    }

    private async _cancelTransfer(item: TransferActivityItem): Promise<void> {
      if (item.id == null) return;
      const id = String(item.id);
      if (this._cancellingIds.has(id)) return;
      this._cancellingIds.add(id);
      try {
        const res = await this._ipc.call(null, 'cancelarTransferencia', id);
        if (res === null) {
          this._toast.show('Não foi possível cancelar esta transferência.', true);
          return;
        }
        this._tracker.markCancelled(item.id);
        this._toast.show('Transferência cancelada.');
        await this._pollState();
      } finally {
        this._cancellingIds.delete(id);
      }
    }

    static formatDrivePath(item: TransferActivityItem | null, driveLetter?: string): string {
      return formatTransferDrivePath(item, driveLetter);
    }

    static _stripFilename(fullPath: string, rawName?: string | null): string {
      return stripTransferFilename(fullPath, rawName);
    }
  }
}
