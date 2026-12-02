// JavaScript (Browser), renderer/modules/transfers-view.js, TeleVault Renderer
(function initTransfersViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});
  const { Formatters, Icons } = UI;

  const MAX_HISTORY_ITEMS = 50;
  const RENDER_TICK_MS = 1000;
  const CHUNK_SIZE_BYTES = 1800 * (1024 * 1024 - 32);

  const ACTIVE_MODE_META = {
    download: {
      rowClass: '',
      icoClass: ' down',
      badgeClass: ' down',
      badgeText: 'DOWNLOAD',
      speedClass: 'text-green',
      pctClass: ' down',
      barClass: ' down',
    },
    encrypting: {
      rowClass: ' tr-encrypting',
      icoClass: ' encrypting',
      badgeClass: ' encrypting',
      badgeText: 'CRIPTOGRAFANDO',
      speedClass: 'text-encrypting',
      pctClass: ' encrypting',
      barClass: ' encrypting',
    },
    upload: {
      rowClass: '',
      icoClass: '',
      badgeClass: '',
      badgeText: 'UPLOAD',
      speedClass: 'text-cyan',
      pctClass: '',
      barClass: '',
    },
  };

  class TransferHistoryTracker {
    constructor() {
      this._previousActive = new Map();
      this._localHistory = [];
    }

    clearLocal() {
      this._localHistory = [];
    }

    track(activity) {
      const visible = (activity || []).filter((a) => /envi|up|baix|down/i.test(a.type));
      const currentMap = this._buildMap(visible);
      const changed = this._hasMembershipChanged(currentMap);
      this._recordFinished(currentMap);
      this._previousActive = currentMap;
      return changed;
    }

    mergedHistory(serverHistory) {
      const merged = new Map();
      for (const item of [...(serverHistory || []), ...this._localHistory]) {
        const key = item.id != null ? `id:${item.id}` : `${item.name || item.path || ''}:${item.ts || item.finishedAt || ''}`;
        merged.set(key, this._normalizeHistoryItem(item));
      }
      return [...merged.values()].slice(-MAX_HISTORY_ITEMS);
    }

    _buildMap(items) {
      const map = new Map();
      for (const item of items) {
        map.set(this._itemKey(item), this._snapshotItem(item));
      }
      return map;
    }

    _itemKey(item) {
      if (item && item.id != null) return String(item.id);
      return `${item.type || ''}:${item.name || ''}:${item.started || ''}`;
    }

    _snapshotItem(item) {
      return {
        id: item.id,
        type: item.type,
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || item.sha256 || '',
        started: item.started || null,
      };
    }

    _hasMembershipChanged(currentMap) {
      if (currentMap.size !== this._previousActive.size) return true;
      for (const key of currentMap.keys()) {
        if (!this._previousActive.has(key)) return true;
      }
      return false;
    }

    _recordFinished(currentMap) {
      for (const [key, prev] of this._previousActive.entries()) {
        if (!currentMap.has(key)) this._appendCompleted(key, prev);
      }
    }

    _appendCompleted(key, prev) {
      const exists = prev.id != null && this._localHistory.some((h) => h.id === prev.id);
      if (exists) return;
      const size = prev.total || prev.done || 0;
      this._localHistory.push({ ...prev, id: prev.id ?? key, done: size, total: size, ts: Date.now() });
      if (this._localHistory.length > MAX_HISTORY_ITEMS) {
        this._localHistory = this._localHistory.slice(-MAX_HISTORY_ITEMS);
      }
    }

    _normalizeHistoryItem(item) {
      return {
        id: item.id,
        type: item.type || 'concluído',
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.total || item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || item.sha256 || '',
        ts: item.ts || item.finishedAt || null,
        doneFlag: true,
      };
    }
  }

  class TransfersView {
    constructor({ dom, ipc, toast, store }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._tracker = new TransferHistoryTracker();
      this._filter = 'todas';
      this._lastRenderMs = 0;
      this._renderTimer = null;
      this._pollTimer = null;
      this._pollInFlight = false;
    }

    bind() {
      for (const btn of this._dom.queryAll('#transfFilters .filter-btn')) {
        btn.addEventListener('click', () => this._selectFilter(btn));
      }
      this._dom.byId('transfFilter').addEventListener('input', () => this._renderImmediate());
      this._dom.byId('btnClearHistory').onclick = () => this._clearHistory();
    }

    onStateChange(state) {
      const changed = this._tracker.track(state.activity);
      this._updateSidebarUploadSpeed(state);
      this._syncPolling(state);
      this._scheduleRender(state, changed);
    }

    _selectFilter(activeBtn) {
      for (const btn of this._dom.queryAll('#transfFilters .filter-btn')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      this._filter = activeBtn.dataset.filtro || 'todas';
      this._renderImmediate();
    }

    _renderImmediate() {
      if (this._store.state) this._scheduleRender(this._store.state, true);
    }

    async _clearHistory() {
      const res = await this._ipc.call(this._dom.byId('btnClearHistory'), 'limparHistoricoTransferencias');
      if (res === null) return;
      this._tracker.clearLocal();
      this._renderImmediate();
      this._toast.show('Histórico de transferências limpo.');
    }

    _updateSidebarUploadSpeed(state) {
      const card = this._dom.byId('sidebarUploadCard');
      const speedEl = this._dom.byId('sidebarUploadSpeed');
      if (!card || !speedEl) return;
      const uploads = (state.activity || []).filter((a) => /envi|up/i.test(a.type));
      if (!uploads.length) {
        card.classList.add('hidden');
        return;
      }
      const totalBps = uploads.reduce((acc, a) => acc + (Number(a.speedBps) || 0), 0);
      speedEl.textContent = Formatters.speed(totalBps);
      card.classList.remove('hidden');
    }

    _syncPolling(state) {
      const hasActive = (state.activity || []).length > 0;
      if (hasActive && !this._pollTimer) {
        this._pollTimer = setInterval(() => this._pollState(), RENDER_TICK_MS);
        return;
      }
      if (!hasActive && this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    }

    async _pollState() {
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

    _scheduleRender(state, immediate) {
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

    _clearRenderTimer() {
      if (!this._renderTimer) return;
      clearTimeout(this._renderTimer);
      this._renderTimer = null;
    }

    _renderList(state) {
      const container = this._dom.byId('activityList');
      if (!container) return;
      const active = state.activity || [];
      const history = this._tracker.mergedHistory(state.transferHistory);
      const uploads = active.filter((a) => /envi|up/i.test(a.type));
      const downloads = active.filter((a) => /baix|down/i.test(a.type));

      this._renderHeaderCounts(state, active, history, uploads, downloads);
      const filtered = this._filterItems(active, history, uploads, downloads);
      if (!filtered.length) return this._renderEmpty(container);
      this._renderRows(container, filtered, state);
    }

    _renderHeaderCounts(state, active, history, uploads, downloads) {
      this._dom.setText('nActiveTransfers', `${active.length} ativa${active.length === 1 ? '' : 's'}`);
      const pending = Math.max(0, Number(state?.telemetry?.pendingSyncCount) || 0);
      this._dom.setText('nPendingSync', `${pending} para sincronizar`);
      this._dom.toggleHidden('pendingSyncPill', pending <= 0);
      this._dom.setText('ftAll', `Todas (${active.length + history.length})`);
      this._dom.setText('ftUploads', `Uploads (${uploads.length})`);
      this._dom.setText('ftDownloads', `Downloads (${downloads.length})`);
      this._dom.setText('ftCompleted', `Concluídas (${history.length})`);
    }

    _filterItems(active, history, uploads, downloads) {
      const byTab = {
        todas: [...active, ...history.slice().reverse()],
        concluida: history.slice().reverse(),
        upload: uploads,
        download: downloads,
      };
      const items = byTab[this._filter] || [];
      const query = (this._dom.byId('transfFilter').value || '').trim().toLowerCase();
      if (!query) return items;
      return items.filter((a) => String(a.name || '').toLowerCase().includes(query) || String(a.path || '').toLowerCase().includes(query));
    }

    _renderEmpty(container) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'Nenhuma transferência nesta visualização.';
      container.replaceChildren(empty);
    }

    _renderRows(container, items, state) {
      const driveLetter = (state.mounted && state.mounted.letter) || state.letter || 'T';
      const frag = document.createDocumentFragment();
      for (const item of items) {
        frag.appendChild(item.doneFlag ? this._buildCompletedRow(item, driveLetter) : this._buildActiveRow(item, driveLetter));
      }
      container.replaceChildren(frag);
    }

    _buildCompletedRow(item, driveLetter) {
      const row = document.createElement('div');
      row.className = 'tr-row';
      const main = document.createElement('div');
      main.className = 'tr-main';
      main.append(this._buildCompletedLeft(item, driveLetter), this._buildCompletedRight(item));
      row.appendChild(main);
      return row;
    }

    _buildCompletedLeft(item, driveLetter) {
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

    _buildCompletedTopLine(item, driveLetter) {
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

    _buildCompletedMeta(item) {
      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const when = document.createElement('span');
      when.textContent = item.ts ? `Concluído às ${new Date(item.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Concluído';
      const verif = this._buildVerifiedBadge();
      meta.append(when, this._dotSep(), verif);
      if (item.hash) meta.append(this._dotSep(), this._shortHashSpan(item.hash));
      return meta;
    }

    _buildVerifiedBadge() {
      const verif = document.createElement('span');
      verif.className = 'flex-ico text-green';
      const txt = document.createElement('span');
      txt.textContent = 'Verificado SHA-256';
      verif.append(Icons.lock('ico-12'), txt);
      return verif;
    }

    _shortHashSpan(hash) {
      const span = document.createElement('span');
      const str = String(hash);
      span.textContent = `${str.slice(0, 7)}...${str.slice(-4)}`;
      return span;
    }

    _buildCompletedRight(item) {
      const right = document.createElement('div');
      right.className = 'tr-right';
      const pct = document.createElement('span');
      pct.className = 'tr-pct-ok';
      pct.textContent = '100%';
      right.append(pct, this._buildCompletedActions(item));
      return right;
    }

    _buildCompletedActions(item) {
      const targetPath = item.path || `/${item.name}`;
      const actions = document.createElement('div');
      actions.className = 'tr-actions';
      actions.append(
        this._buildIconButton('Abrir arquivo', Icons.file(), () => this._openTarget('openDriveFile', targetPath)),
        this._buildIconButton('Abrir pasta', Icons.folder(), () => this._openTarget('openDriveFolder', targetPath))
      );
      return actions;
    }

    _openTarget(method, targetPath) {
      const fn = this._ipc.raw && this._ipc.raw[method];
      if (fn) fn(targetPath);
    }

    _resolveActiveMode(item) {
      if (/baix|down/i.test(item.type)) return 'download';
      if (item.type === 'recebendo') return 'encrypting';
      return 'upload';
    }

    _modeIcon(mode) {
      if (mode === 'download') return Icons.download();
      if (mode === 'encrypting') return Icons.lock('ico-18');
      return Icons.upload();
    }

    _modeStageLabel(mode, curChunk, totalChunks) {
      if (mode === 'download') return 'Decodificando AES-GCM';
      if (mode === 'encrypting') return 'Criptografando AES-256-GCM';
      return `Parte ${curChunk}/${totalChunks}`;
    }

    _buildActiveRow(item, driveLetter) {
      const mode = this._resolveActiveMode(item);
      const meta = ACTIVE_MODE_META[mode];
      const pct = item.total ? Math.min(100, Math.round((item.done / item.total) * 100)) : 0;
      const row = document.createElement('div');
      row.className = `tr-row${meta.rowClass}`;
      const main = document.createElement('div');
      main.className = 'tr-main';
      main.append(this._buildActiveLeft(item, driveLetter, mode, meta), this._buildActiveRight(pct, meta));
      row.append(main, this._buildProgressBar(pct, meta));
      return row;
    }

    _buildActiveLeft(item, driveLetter, mode, meta) {
      const left = document.createElement('div');
      left.className = 'tr-left';
      const icoBox = document.createElement('div');
      icoBox.className = `tr-ico-box${meta.icoClass}`;
      const dot = document.createElement('span');
      dot.className = 'tr-dot pulse';
      icoBox.append(this._modeIcon(mode), dot);
      const info = document.createElement('div');
      info.className = 'tr-info';
      info.append(this._buildActiveTopLine(item, driveLetter, meta), this._buildActiveMeta(item, mode, meta));
      left.append(icoBox, info);
      return left;
    }

    _buildActiveTopLine(item, driveLetter, meta) {
      const topLine = document.createElement('div');
      topLine.className = 'tr-top-line';
      const name = document.createElement('span');
      name.className = 'tr-name';
      name.textContent = item.name;
      const badge = document.createElement('span');
      badge.className = `tr-badge${meta.badgeClass}`;
      badge.textContent = meta.badgeText;
      topLine.append(name, badge, this._buildPathSpan(item, driveLetter));
      return topLine;
    }

    _buildActiveMeta(item, mode, modeMeta) {
      const speedBps = item.speedBps || 0;
      const eta = (item.total && speedBps > 0 && item.total > item.done) ? Formatters.eta((item.total - item.done) / speedBps) : '—';
      const totalChunks = Math.max(1, Math.ceil((item.total || 1) / CHUNK_SIZE_BYTES));
      const curChunk = Math.min(totalChunks, Math.max(1, Math.ceil((item.done || 1) / CHUNK_SIZE_BYTES)));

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
      chunkSpan.textContent = this._modeStageLabel(mode, curChunk, totalChunks);
      meta.append(vol, this._dotSep(), spd, this._dotSep(), etaSpan, this._dotSep(), chunkSpan);
      return meta;
    }

    _buildActiveRight(pct, meta) {
      const right = document.createElement('div');
      right.className = 'tr-right';
      const pctEl = document.createElement('span');
      pctEl.className = `tr-pct${meta.pctClass}`;
      pctEl.textContent = `${pct}%`;
      const act = document.createElement('div');
      act.className = 'tr-actions';
      act.append(this._buildIconButton('Pausar transferência', Icons.pause()), this._buildIconButton('Cancelar transferência', Icons.close()));
      right.append(pctEl, act);
      return right;
    }

    _buildProgressBar(pct, meta) {
      const bar = document.createElement('div');
      bar.className = `tr-bar${meta.barClass}`;
      const fill = document.createElement('i');
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      return bar;
    }

    _buildPathSpan(item, driveLetter) {
      const pathSpan = document.createElement('span');
      pathSpan.className = 'tr-path';
      const dest = TransfersView.formatDrivePath(item, driveLetter);
      pathSpan.textContent = dest;
      pathSpan.title = dest;
      return pathSpan;
    }

    _buildIconButton(label, iconEl, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.appendChild(iconEl);
      if (onClick) btn.onclick = onClick;
      return btn;
    }

    _dotSep() {
      const sep = document.createElement('span');
      sep.textContent = '·';
      return sep;
    }

    static formatDrivePath(item, driveLetter) {
      const letter = String(driveLetter || 'T').replace(/:.*$/, '').toUpperCase() || 'T';
      const root = `${letter}:\\`;
      const raw = String((item && item.path) || '').trim().replace(/\//g, '\\');
      if (!raw) return root;
      const prefixed = /^[A-Za-z]:\\?/.test(raw)
        ? raw.replace(/^([A-Za-z]):\\?/, (_, l) => `${l.toUpperCase()}:\\`)
        : `${root}${raw.replace(/^\\+/, '')}`;
      const cleaned = TransfersView._stripFilename(prefixed, item && item.name);
      return cleaned.endsWith('\\') ? cleaned : `${cleaned}\\`;
    }

    static _stripFilename(fullPath, rawName) {
      const name = String(rawName || '').trim();
      if (!name) return fullPath;
      const suffix = `\\${name}`;
      if (!fullPath.toLowerCase().endsWith(suffix.toLowerCase())) return fullPath;
      return fullPath.slice(0, fullPath.length - name.length);
    }
  }

  UI.TransferHistoryTracker = TransferHistoryTracker;
  UI.TransfersView = TransfersView;
})(window);
