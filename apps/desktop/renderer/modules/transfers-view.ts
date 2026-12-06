// TypeScript (Browser), renderer/modules/transfers-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  const MAX_HISTORY_ITEMS = 50;
  const RENDER_TICK_MS = 1000;
  const DEFAULT_PART_SIZE_MIB = 20;
  const MTPROTO_CHUNK_BYTES = 512 * 1024;

  interface ActiveModeMeta {
    rowClass: string;
    icoClass: string;
    badgeClass: string;
    badgeText: string;
    speedClass: string;
    pctClass: string;
    barClass: string;
  }

  interface ResolvedPartItem {
    partIndex: number;
    displayNumber: number;
    totalParts: number;
    plainSize: number;
    doneBytes: number;
    status: 'pending' | 'uploading' | 'downloading' | 'done' | 'error';
    msgId?: number;
    error?: string;
  }

  const ACTIVE_MODE_META: Record<string, ActiveModeMeta> = {
    download: { rowClass: '', icoClass: ' down', badgeClass: ' down', badgeText: 'DOWNLOAD', speedClass: 'text-green', pctClass: ' down', barClass: ' down' },
    encrypting: { rowClass: ' tr-encrypting', icoClass: ' encrypting', badgeClass: ' encrypting', badgeText: 'CRIPTOGRAFANDO', speedClass: 'text-encrypting', pctClass: ' encrypting', barClass: ' encrypting' },
    paused: { rowClass: ' tr-paused', icoClass: ' paused', badgeClass: ' paused', badgeText: 'PAUSADO', speedClass: 'text-muted', pctClass: ' paused', barClass: ' paused' },
    error: { rowClass: ' tr-error', icoClass: ' error', badgeClass: ' error', badgeText: 'ERRO', speedClass: 'text-err', pctClass: ' error', barClass: ' error' },
    upload: { rowClass: '', icoClass: '', badgeClass: '', badgeText: 'UPLOAD', speedClass: 'text-cyan', pctClass: '', barClass: '' },
  };

  type LocalHistoryEntry = TransferSnapshot & { ts: number; partsState?: TransferPartState[] };

  function resolveTransferParts(item: TransferActivityItem, partSizeMib: number): ResolvedPartItem[] {
    if (Array.isArray(item.partsState) && item.partsState.length > 0) {
      const zeroBased = item.partsState.some((part) => part.partIndex === 0);
      const totalParts = item.partsState[0].totalParts || item.partsState.length;
      return item.partsState.map((part) => ({
        partIndex: part.partIndex,
        displayNumber: zeroBased ? part.partIndex + 1 : part.partIndex,
        totalParts,
        plainSize: Number(part.plainSize) || 0,
        doneBytes: Number(part.doneBytes) || 0,
        status: part.status || 'pending',
        msgId: part.msgId,
        error: part.error,
      }));
    }
    const partSizeBytes = Math.max(1, partSizeMib) * 1024 * 1024;
    const totalBytes = Number(item.total) || 0;
    if (totalBytes <= partSizeBytes) return [];
    const totalParts = Math.ceil(totalBytes / partSizeBytes);
    const doneTotal = Number(item.done) || 0;
    const isDownload = /baix|down/i.test(item.type || '');
    const parts: ResolvedPartItem[] = [];
    for (let idx = 0; idx < totalParts; idx++) {
      const offset = idx * partSizeBytes;
      const plainSize = Math.min(partSizeBytes, Math.max(0, totalBytes - offset));
      const doneBytes = Math.max(0, Math.min(plainSize, doneTotal - offset));
      const status = resolveSyntheticPartStatus(item, doneBytes, plainSize, isDownload, idx, doneTotal, offset);
      parts.push({ partIndex: idx, displayNumber: idx + 1, totalParts, plainSize, doneBytes, status });
    }
    return parts;
  }

  function resolveSyntheticPartStatus(
    item: TransferActivityItem,
    doneBytes: number,
    plainSize: number,
    isDownload: boolean,
    idx: number,
    doneTotal: number,
    offset: number
  ): 'pending' | 'uploading' | 'downloading' | 'done' | 'error' {
    if (item.doneFlag || doneBytes >= plainSize) return 'done';
    if (item.status === 'error' || item.error) return 'error';
    if (doneBytes > 0 || (idx === 0 && doneTotal >= 0 && offset === 0)) {
      return isDownload ? 'downloading' : 'uploading';
    }
    return 'pending';
  }

  function partStatusLabel(status: ResolvedPartItem['status']): { text: string; cls: string } {
    if (status === 'done') return { text: 'Concluída', cls: 'part-badge done' };
    if (status === 'uploading') return { text: 'Enviando', cls: 'part-badge active' };
    if (status === 'downloading') return { text: 'Baixando', cls: 'part-badge active' };
    if (status === 'error') return { text: 'Erro', cls: 'part-badge error' };
    return { text: 'Pendente', cls: 'part-badge pending' };
  }

  export class TransferHistoryTracker {
    private _previousActive: Map<string, TransferSnapshot>;
    private _localHistory: LocalHistoryEntry[];
    private _cancelledKeys: Set<string>;

    constructor() {
      this._previousActive = new Map();
      this._localHistory = [];
      this._cancelledKeys = new Set();
    }

    clearLocal(): void {
      this._localHistory = [];
      this._cancelledKeys.clear();
    }

    markCancelled(id: string | number | undefined): void {
      if (id == null) return;
      this._cancelledKeys.add(String(id));
    }

    track(activity: TransferActivityItem[]): boolean {
      const visible = (activity || []).filter((a) => /envi|up|baix|down/i.test(a.type || ''));
      const currentMap = this._buildMap(visible);
      const changed = this._hasMembershipChanged(currentMap);
      this._recordFinished(currentMap);
      this._previousActive = currentMap;
      return changed;
    }

    mergedHistory(serverHistory?: TransferActivityItem[]): TransferHistoryEntry[] {
      const merged = new Map<string, TransferHistoryEntry>();
      for (const item of [...(serverHistory || []), ...this._localHistory]) {
        merged.set(this._historyKey(item), this._normalizeHistoryItem(item));
      }
      return [...merged.values()].slice(-MAX_HISTORY_ITEMS);
    }

    private _historyKey(item: TransferActivityItem | TransferSnapshot): string {
      if (item.id != null) return `id:${item.id}`;
      const ts = ('ts' in item ? item.ts : null) ?? ('finishedAt' in item ? item.finishedAt : null) ?? '';
      return `${item.name || item.path || ''}:${ts}`;
    }

    private _buildMap(items: TransferActivityItem[]): Map<string, TransferSnapshot> {
      const map = new Map<string, TransferSnapshot>();
      for (const item of items) map.set(this._itemKey(item), this._snapshotItem(item));
      return map;
    }

    private _itemKey(item: TransferActivityItem): string {
      if (item && item.id != null) return String(item.id);
      return `${item.type || ''}:${item.name || ''}:${item.started || ''}`;
    }

    private _snapshotItem(item: TransferActivityItem): TransferSnapshot {
      return {
        id: item.id,
        type: item.type || '',
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || item.sha256 || '',
        started: item.started || null,
      };
    }

    private _hasMembershipChanged(currentMap: Map<string, TransferSnapshot>): boolean {
      if (currentMap.size !== this._previousActive.size) return true;
      for (const key of currentMap.keys()) if (!this._previousActive.has(key)) return true;
      return false;
    }

    private _recordFinished(currentMap: Map<string, TransferSnapshot>): void {
      for (const [key, prev] of this._previousActive.entries()) {
        if (!currentMap.has(key)) this._appendCompleted(key, prev);
      }
    }

    private _appendCompleted(key: string, prev: TransferSnapshot): void {
      if (this._cancelledKeys.has(key) || (prev.id != null && this._cancelledKeys.has(String(prev.id)))) {
        this._cancelledKeys.delete(key);
        if (prev.id != null) this._cancelledKeys.delete(String(prev.id));
        return;
      }
      if (prev.id != null && this._localHistory.some((h) => h.id === prev.id)) return;
      const size = prev.total || prev.done || 0;
      this._localHistory.push({ ...prev, id: prev.id ?? key, done: size, total: size, ts: Date.now() });
      if (this._localHistory.length > MAX_HISTORY_ITEMS) this._localHistory = this._localHistory.slice(-MAX_HISTORY_ITEMS);
    }

    private _normalizeHistoryItem(item: TransferActivityItem | TransferSnapshot): TransferHistoryEntry {
      const ts = ('ts' in item ? item.ts : null) ?? ('finishedAt' in item ? item.finishedAt : null) ?? null;
      return {
        id: item.id,
        type: item.type || 'concluído',
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.total || item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || ('sha256' in item ? item.sha256 : '') || '',
        started: item.started ?? null,
        ts,
        doneFlag: true,
      };
    }
  }

  export class TransfersView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _tracker: TransferHistoryTracker;
    private _filter = 'all';
    private _lastRenderMs = 0;
    private _renderTimer: ReturnType<typeof setTimeout> | null = null;
    private _pollTimer: ReturnType<typeof setInterval> | null = null;
    private _pollInFlight = false;
    private _partSizeMib = DEFAULT_PART_SIZE_MIB;
    private _expandedIds = new Set<string>();
    private _allPaused = false;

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
    }

    onStateChange(state: RendererState): void {
      this._partSizeMib = state.partSizeMib || DEFAULT_PART_SIZE_MIB;
      const changed = this._tracker.track(state.activity);
      this._updateSidebarUploadSpeed(state);
      this._syncPolling(state);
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
      const res = await this._ipc.call(this._dom.byId('clearCompletedBtn'), 'limparHistoricoTransferencias');
      if (res === null) return;
      this._tracker.clearLocal();
      this._renderImmediate();
      this._toast.show('Histórico de transferências limpo.');
    }

    private async _togglePauseAll(): Promise<void> {
      const active = this._store.state?.activity || [];
      if (active.length === 0) return;
      const shouldPause = !this._allPaused;
      const method = shouldPause ? 'pausarTransferencia' : 'retomarTransferencia';
      for (const item of active) {
        if (item.id != null) await this._ipc.call(null, method, String(item.id));
      }
      this._allPaused = shouldPause;
      this._dom.setText('pauseAllLabel', shouldPause ? 'Retomar tudo' : 'Pausar tudo');
      this._toast.show(shouldPause ? 'Todas as transferências pausadas.' : 'Transferências retomadas.');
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

    private _syncPolling(state: RendererState): void {
      const hasActive = (state.activity || []).length > 0;
      if (hasActive && !this._pollTimer) {
        this._pollTimer = setInterval(() => void this._pollState(), RENDER_TICK_MS);
        return;
      }
      if (!hasActive && this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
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
      const uploads = active.filter((a) => /envi|up/i.test(a.type || ''));
      const downloads = active.filter((a) => /baix|down/i.test(a.type || ''));
      const errors = active.filter((a) => this._isTransferError(a));

      this._renderHeaderCounts(state, active, history, uploads, downloads, errors);
      const filtered = this._filterItems(active, history, uploads, downloads, errors);
      if (!filtered.length) {
        this._renderEmpty(container);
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
      errors: TransferActivityItem[]
    ): void {
      this._dom.setText('nActiveTransfers', `${active.length} ativa${active.length === 1 ? '' : 's'}`);
      const pending = Math.max(0, Number(state.telemetry?.pendingSyncCount) || 0);
      this._dom.setText('nPendingSync', `${pending} para sincronizar`);
      this._dom.toggleHidden('pendingSyncPill', pending <= 0);
      this._dom.setText('transfConcurrencyLabel', `${state.transfersSimultaneas || 4} simultâneas`);
      this._dom.setText('ftAll', `Todas (${active.length + history.length})`);
      this._dom.setText('ftUploads', `Uploads (${uploads.length})`);
      this._dom.setText('ftDownloads', `Downloads (${downloads.length})`);
      this._dom.setText('ftCompleted', `Concluídas (${history.length})`);
      this._dom.setText('ftErrors', `Erros (${errors.length})`);

      const speed = Number(state.telemetry?.transferSpeedBps) || 0;
      const queued = Number(state.telemetry?.queuedUploads) || pending;
      this._dom.setText('kpiTransfActive', String(active.length));
      this._dom.setText('kpiTransfSpeed', `${Formatters.bytes(speed)}/s`);
      this._dom.setText('kpiTransfDone', String(history.length));
      this._dom.setText('kpiTransfQueued', String(queued));
    }

    private _filterItems(
      active: TransferActivityItem[],
      history: TransferHistoryEntry[],
      uploads: TransferActivityItem[],
      downloads: TransferActivityItem[],
      errors: TransferActivityItem[]
    ): Array<TransferActivityItem | TransferHistoryEntry> {
      const byTab: Record<string, Array<TransferActivityItem | TransferHistoryEntry>> = {
        all: [...active, ...history.slice().reverse()],
        completed: history.slice().reverse(),
        upload: uploads,
        download: downloads,
        error: errors,
      };
      const items = byTab[this._filter] || [];
      const searchEl = this._dom.byId<HTMLInputElement>('queueSearch');
      const query = (searchEl?.value || '').trim().toLowerCase();
      if (!query) return items;
      return items.filter((a) => String(a.name || '').toLowerCase().includes(query) || String(a.path || '').toLowerCase().includes(query));
    }

    private _renderEmpty(container: HTMLElement): void {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'Nenhuma transferência nesta visualização.';
      container.replaceChildren(empty);
    }

    private _renderRows(container: HTMLElement, items: Array<TransferActivityItem | TransferHistoryEntry>, state: RendererState): void {
      const driveLetter = state.mounted?.letter || state.letter || 'T';
      const frag = document.createDocumentFragment();
      for (const item of items) {
        frag.appendChild(item.doneFlag
          ? this._buildCompletedRow(item as TransferHistoryEntry, driveLetter)
          : this._buildActiveRow(item as TransferActivityItem, driveLetter));
      }
      container.replaceChildren(frag);
    }

    private _itemStableKey(item: TransferActivityItem | TransferHistoryEntry): string {
      if (item.id != null) return String(item.id);
      return `${item.name || ''}:${item.path || ''}:${item.started || ''}`;
    }

    private _buildCompletedRow(item: TransferHistoryEntry, driveLetter: string): HTMLElement {
      const row = document.createElement('div');
      row.className = 'tr-row transfer-row';
      row.dataset.type = 'completed';
      row.dataset.name = item.name;
      const main = document.createElement('div');
      main.className = 'tr-main';
      main.append(this._buildCompletedLeft(item, driveLetter), this._buildCompletedRight(item));
      row.appendChild(main);
      return row;
    }

    private _buildCompletedLeft(item: TransferHistoryEntry, driveLetter: string): HTMLElement {
      const left = document.createElement('div');
      left.className = 'tr-left';
      const icoBox = document.createElement('div');
      icoBox.className = 'tr-ico-box ok';
      icoBox.appendChild(Icons.checkCircle());
      const info = document.createElement('div');
      info.className = 'tr-info';
      info.append(this._buildCompletedTopLine(item, driveLetter), this._buildCompletedMeta(item));
      left.append(icoBox, info);
      return left;
    }

    private _buildCompletedTopLine(item: TransferHistoryEntry, driveLetter: string): HTMLElement {
      const topLine = document.createElement('div');
      topLine.className = 'tr-top-line';
      const name = document.createElement('span');
      name.className = 'tr-name';
      name.textContent = item.name;
      const sizeBadge = document.createElement('span');
      sizeBadge.className = 'tr-badge size';
      sizeBadge.textContent = Formatters.bytes(item.total || item.done);
      topLine.append(name, sizeBadge, this._buildPathSpan(item, driveLetter));
      return topLine;
    }

    private _buildCompletedMeta(item: TransferHistoryEntry): HTMLElement {
      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const when = document.createElement('span');
      when.textContent = item.ts ? `Concluído às ${new Date(item.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Concluído';
      meta.append(when, this._dotSep(), this._buildVerifiedBadge());
      if (item.hash) meta.append(this._dotSep(), this._shortHashSpan(item.hash));
      return meta;
    }

    private _buildVerifiedBadge(): HTMLElement {
      const verif = document.createElement('span');
      verif.className = 'flex-ico text-green';
      const txt = document.createElement('span');
      txt.textContent = 'Verificado SHA-256';
      verif.append(Icons.lock('ico-12'), txt);
      return verif;
    }

    private _shortHashSpan(hash: string): HTMLSpanElement {
      const span = document.createElement('span');
      const str = String(hash);
      span.textContent = `${str.slice(0, 7)}...${str.slice(-4)}`;
      return span;
    }

    private _buildCompletedRight(item: TransferHistoryEntry): HTMLElement {
      const right = document.createElement('div');
      right.className = 'tr-right';
      const pct = document.createElement('span');
      pct.className = 'tr-pct-ok';
      pct.textContent = '100%';
      right.append(pct, this._buildCompletedActions(item));
      return right;
    }

    private _buildCompletedActions(item: TransferHistoryEntry): HTMLElement {
      const targetPath = item.path || `/${item.name}`;
      const actions = document.createElement('div');
      actions.className = 'tr-actions';
      actions.append(
        this._buildIconButton('Abrir arquivo', Icons.file(), () => this._openTarget('openDriveFile', targetPath)),
        this._buildIconButton('Abrir pasta', Icons.folder(), () => this._openTarget('openDriveFolder', targetPath))
      );
      return actions;
    }

    private _openTarget(method: string, targetPath: string): void {
      const raw = this._ipc.raw as unknown as Record<string, ((p: string) => void) | undefined>;
      const fn = raw[method];
      if (fn) fn(targetPath);
    }

    private _resolveActiveMode(item: TransferActivityItem): string {
      if (item.status === 'error' || item.error) return 'error';
      if (item.paused) return 'paused';
      if (/baix|down/i.test(item.type || '')) return 'download';
      if (item.type === 'recebendo') return 'encrypting';
      return 'upload';
    }

    private _modeIcon(mode: string): SVGElement {
      if (mode === 'download') return Icons.download();
      if (mode === 'encrypting') return Icons.lock('ico-18');
      return Icons.upload();
    }

    private _modeStageLabel(mode: string, curChunk: number, totalChunks: number, manualPaused = false): string {
      if (mode === 'download') return 'Decodificando AES-GCM';
      if (mode === 'encrypting') return 'Criptografando AES-256-GCM';
      if (mode === 'paused') return manualPaused ? 'Pausado pelo usuário' : 'Pausado pelo limite de uploads';
      return `Parte ${curChunk}/${totalChunks}`;
    }

    private _buildActiveRow(item: TransferActivityItem, driveLetter: string): HTMLElement {
      const mode = this._resolveActiveMode(item);
      const meta = ACTIVE_MODE_META[mode] || ACTIVE_MODE_META.upload;
      const pct = item.total ? Math.min(100, Math.round(((item.done || 0) / item.total) * 100)) : 0;
      const parts = resolveTransferParts(item, this._partSizeMib);
      const row = document.createElement('div');
      row.className = `tr-row transfer-row${meta.rowClass}`;
      row.dataset.type = mode;
      row.dataset.name = item.name || '';
      const main = document.createElement('div');
      main.className = 'tr-main';
      main.append(this._buildActiveLeft(item, driveLetter, mode, meta), this._buildActiveRight(item, pct, meta, parts));
      row.append(main, this._buildProgressBar(pct, meta));
      if (parts.length > 0) row.appendChild(this._buildPartsAccordionPanel(item, parts));
      return row;
    }

    private _buildActiveLeft(item: TransferActivityItem, driveLetter: string, mode: string, meta: ActiveModeMeta): HTMLElement {
      const left = document.createElement('div');
      left.className = 'tr-left';
      const icoBox = document.createElement('div');
      icoBox.className = `tr-ico-box${meta.icoClass}`;
      const dot = document.createElement('span');
      dot.className = 'tr-dot pulse';
      icoBox.append(this._modeIcon(mode), dot);
      const info = document.createElement('div');
      info.className = 'tr-info';
      info.append(this._buildActiveTopLine(item, driveLetter, meta), this._buildActiveMeta(item, mode, meta, this._partSizeMib));
      left.append(icoBox, info);
      return left;
    }

    private _buildActiveTopLine(item: TransferActivityItem, driveLetter: string, meta: ActiveModeMeta): HTMLElement {
      const topLine = document.createElement('div');
      topLine.className = 'tr-top-line';
      const name = document.createElement('span');
      name.className = 'tr-name';
      name.textContent = item.name || '';
      const badge = document.createElement('span');
      badge.className = `tr-badge${meta.badgeClass}`;
      badge.textContent = meta.badgeText;
      topLine.append(name, badge, this._buildPathSpan(item, driveLetter));
      return topLine;
    }

    private _buildActiveMeta(item: TransferActivityItem, mode: string, modeMeta: ActiveModeMeta, partSizeMib: number): HTMLElement {
      const speedBps = item.speedBps || 0;
      const totalBytes = Number(item.total) || 0;
      const partSizeBytes = partSizeMib * 1024 * 1024;
      const totalChunks = Math.max(1, Math.ceil(totalBytes / partSizeBytes));
      const curChunk = Math.min(totalChunks, Math.max(1, Math.ceil((item.done || 1) / partSizeBytes)));
      const eta = (totalBytes && speedBps > 0 && totalBytes > (item.done || 0)) ? Formatters.eta((totalBytes - (item.done || 0)) / speedBps) : '—';

      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const vol = document.createElement('span');
      vol.className = 'text-white';
      vol.textContent = item.total ? `${Formatters.bytes(item.done)} de ${Formatters.bytes(item.total)}` : Formatters.bytes(item.done);
      const spd = document.createElement('span');
      spd.className = modeMeta.speedClass;
      spd.textContent = Formatters.speed(speedBps);
      const etaSpan = document.createElement('span');
      etaSpan.textContent = `ETA: ${eta}`;
      const chunkSpan = document.createElement('span');
      chunkSpan.className = mode === 'encrypting' ? 'text-encrypting' : 'text-green';
      chunkSpan.textContent = this._modeStageLabel(mode, curChunk, totalChunks, !!item.manualPaused);
      meta.append(vol, this._dotSep(), spd, this._dotSep(), etaSpan, this._dotSep(), chunkSpan);
      return meta;
    }

    private _buildActiveRight(item: TransferActivityItem, pct: number, meta: ActiveModeMeta, parts: ResolvedPartItem[]): HTMLElement {
      const right = document.createElement('div');
      right.className = 'tr-right';
      const pctEl = document.createElement('span');
      pctEl.className = `tr-pct${meta.pctClass}`;
      pctEl.textContent = `${pct}%`;
      const act = document.createElement('div');
      act.className = 'tr-actions';
      const pauseBtn = item.manualPaused
        ? this._buildIconButton('Retomar transferência', Icons.play('ico-15'), () => void this._togglePauseTransfer(item, false))
        : this._buildIconButton('Pausar transferência', Icons.pause(), () => void this._togglePauseTransfer(item, true));
      const cancelBtn = this._buildIconButton('Cancelar transferência', Icons.close(), () => void this._cancelTransfer(item));
      act.append(pauseBtn, cancelBtn);
      if (parts.length > 0) act.append(this._buildAccordionToggle(item));
      right.append(pctEl, act);
      return right;
    }

    private _buildAccordionToggle(item: TransferActivityItem): HTMLButtonElement {
      const key = this._itemStableKey(item);
      const expanded = this._expandedIds.has(key);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm transfer-accordion-btn';
      btn.title = 'Detalhes das partes lógicas';
      btn.setAttribute('aria-label', 'Expandir partes do arquivo');
      btn.setAttribute('aria-expanded', String(expanded));
      btn.append(expanded ? Icons.chevronDown('ico-15') : Icons.chevronRight('ico-15'));
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        this._toggleAccordion(key, btn);
      });
      return btn;
    }

    private _toggleAccordion(key: string, btn: HTMLButtonElement): void {
      const nextExpanded = !this._expandedIds.has(key);
      if (nextExpanded) this._expandedIds.add(key);
      if (!nextExpanded) this._expandedIds.delete(key);
      btn.setAttribute('aria-expanded', String(nextExpanded));
      btn.replaceChildren(nextExpanded ? Icons.chevronDown('ico-15') : Icons.chevronRight('ico-15'));
      const row = btn.closest('.transfer-row');
      const panel = row?.querySelector('.transfer-parts-panel');
      if (panel) panel.classList.toggle('hidden', !nextExpanded);
    }

    private _buildPartsAccordionPanel(item: TransferActivityItem, parts: ResolvedPartItem[]): HTMLElement {
      const key = this._itemStableKey(item);
      const expanded = this._expandedIds.has(key);
      const panel = document.createElement('div');
      panel.className = `transfer-parts-panel${expanded ? '' : ' hidden'}`;
      for (const part of parts) panel.append(this._buildSinglePartRow(item, part));
      return panel;
    }

    private _buildSinglePartRow(item: TransferActivityItem, part: ResolvedPartItem): HTMLElement {
      const row = document.createElement('div');
      row.className = 'transfer-part-row';
      const padNum = String(part.displayNumber).padStart(2, '0');
      const label = this._makeSpan(`Parte ${padNum}/${part.totalParts}`, 'part-label mono-val');
      const size = this._makeSpan(Formatters.bytes(part.plainSize), 'mono-xs text-muted');
      const totalChunks = Math.max(1, Math.ceil(part.plainSize / MTPROTO_CHUNK_BYTES));
      const doneChunks = Math.min(totalChunks, Math.floor(part.doneBytes / MTPROTO_CHUNK_BYTES));
      const pct = part.plainSize > 0 ? Math.min(100, Math.round((part.doneBytes / part.plainSize) * 100)) : 0;
      const chunkText = part.status === 'done' ? '100%' : `${pct}% · ${doneChunks}/${totalChunks} chunks (512 KiB)`;
      const progress = this._makeSpan(chunkText, 'mono-xs text-cyan');
      const statusMeta = partStatusLabel(part.status);
      const badge = this._makeSpan(statusMeta.text, statusMeta.cls);
      row.append(label, size, progress);
      if (part.msgId != null) row.append(this._makeSpan(`msg #${part.msgId}`, 'mono-xs text-muted'));
      row.append(badge);
      if (part.status === 'error') row.append(this._buildRetryPartBtn(item, part));
      return row;
    }

    private _buildRetryPartBtn(item: TransferActivityItem, part: ResolvedPartItem): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-retry-part';
      btn.setAttribute('data-retry-part', String(part.partIndex));
      btn.textContent = 'Retentar parte';
      btn.addEventListener('click', () => void this._retryPart(item, part));
      return btn;
    }

    private async _retryPart(item: TransferActivityItem, part: ResolvedPartItem): Promise<void> {
      const fn = this._ipc.raw.retentarParteTransferencia;
      if (fn && item.id != null) {
        await this._ipc.call(null, 'retentarParteTransferencia', String(item.id), part.partIndex);
      }
      this._toast.show(`Reenvio da parte ${part.displayNumber} solicitado.`);
    }

    private async _togglePauseTransfer(item: TransferActivityItem, pause: boolean): Promise<void> {
      if (item.id == null) return;
      const method = pause ? 'pausarTransferencia' : 'retomarTransferencia';
      const res = await this._ipc.call<{ ok?: boolean }>(null, method, String(item.id));
      if (!res || !res.ok) {
        this._toast.show(pause ? 'Não foi possível pausar esta transferência.' : 'Não foi possível retomar esta transferência.', true);
        return;
      }
      this._toast.show(pause ? 'Transferência pausada.' : 'Transferência retomada.');
      await this._pollState();
    }

    private async _cancelTransfer(item: TransferActivityItem): Promise<void> {
      if (item.id == null) return;
      this._tracker.markCancelled(item.id);
      const res = await this._ipc.call<{ ok?: boolean }>(null, 'cancelarTransferencia', String(item.id));
      if (!res || !res.ok) {
        this._toast.show('Não foi possível cancelar esta transferência.', true);
        return;
      }
      this._toast.show('Transferência cancelada.');
      await this._pollState();
    }

    private _buildProgressBar(pct: number, meta: ActiveModeMeta): HTMLElement {
      const bar = document.createElement('div');
      bar.className = `tr-bar${meta.barClass}`;
      const fill = document.createElement('i');
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      return bar;
    }

    private _buildPathSpan(item: TransferActivityItem | TransferHistoryEntry, driveLetter: string): HTMLSpanElement {
      const pathSpan = document.createElement('span');
      pathSpan.className = 'tr-path';
      const dest = TransfersView.formatDrivePath(item, driveLetter);
      pathSpan.textContent = dest;
      pathSpan.title = dest;
      return pathSpan;
    }

    private _buildIconButton(label: string, iconEl: SVGElement, onClick?: () => void): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.appendChild(iconEl);
      if (onClick) btn.onclick = onClick;
      return btn;
    }

    private _makeSpan(text: string, cls = ''): HTMLSpanElement {
      const span = document.createElement('span');
      if (cls) span.className = cls;
      span.textContent = text;
      return span;
    }

    private _dotSep(): HTMLSpanElement {
      const sep = document.createElement('span');
      sep.textContent = '·';
      return sep;
    }

    static formatDrivePath(item: TransferActivityItem | null, driveLetter?: string): string {
      const letter = String(driveLetter || 'T').replace(/:.*$/, '').toUpperCase() || 'T';
      const root = `${letter}:\\`;
      const raw = String((item && item.path) || '').trim().replace(/\//g, '\\');
      if (!raw) return root;
      const prefixed = /^[A-Za-z]:\\?/.test(raw)
        ? raw.replace(/^([A-Za-z]):\\?/, (_, l: string) => `${l.toUpperCase()}:\\`)
        : `${root}${raw.replace(/^\\+/, '')}`;
      const cleaned = TransfersView._stripFilename(prefixed, item && item.name);
      return cleaned.endsWith('\\') ? cleaned : `${cleaned}\\`;
    }

    static _stripFilename(fullPath: string, rawName?: string | null): string {
      const name = String(rawName || '').trim();
      if (!name) return fullPath;
      const suffix = `\\${name}`;
      if (!fullPath.toLowerCase().endsWith(suffix.toLowerCase())) return fullPath;
      return fullPath.slice(0, fullPath.length - name.length);
    }
  }
}
