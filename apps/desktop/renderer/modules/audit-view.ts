// TypeScript (Browser), renderer/modules/audit-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  const LEVEL_CLASS: Record<string, string> = {
    ERR: ' err',
    WARN: ' warn',
    INFO: ' info',
  };

  export class AuditView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _typeFilter: string;
    private _levelFilter: string;
    private _eventsCache: AuditEventRaw[];
    private _selectedId: string | null;
    private _autoScroll: boolean;
    private _paused: boolean;
    private _clearedAfterId: string | null;
    private _clearedAfterTs: number;
    private _expandedIds: Set<string>;

    constructor({ dom, ipc, toast }: SimpleViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._typeFilter = '';
      this._levelFilter = '';
      this._eventsCache = [];
      this._selectedId = null;
      this._autoScroll = true;
      this._paused = false;
      this._clearedAfterId = null;
      this._clearedAfterTs = 0;
      this._expandedIds = new Set<string>();
    }

    bind(): void {
      this._bindFilters();
      this._bindControls();
    }

    renderTelemetry(state: RendererState): void {
      const t = state.telemetry || {};
      this._dom.setText('audVerified', t.pingMs != null ? `${t.pingMs}ms` : '—');
      this._dom.setText('audKpiRtt', `${t.pingMs != null ? t.pingMs + 'ms' : '—'} RTT · ${t.dcLabel || '—'} (TLS 1.3)`);
      this._dom.setText('audRotation', AuditView.formatDuration(t.sessionStartedAt));
      this._dom.setText('audPipePayload', `${(t.blockSizeBytes || 1048576).toLocaleString('pt-BR')}B`);
      this._dom.setText('audPipeTarget', `Telegram ${t.dcId ? 'DC' + t.dcId : '—'}`);
      this._dom.setText('audDokanyBuf', `${Formatters.bytes(t.cacheUsedBytes || 0)} / ${Formatters.bytes(t.cacheMaxBytes || 0)}`);
      this._dom.setText('audCurrentSpeed', t.transferSpeedBps ? `${Formatters.bytes(t.transferSpeedBps)}/s` : '0 B/s');
      this._dom.setText('audQueueChunks', String((state.activity || []).length));
      this._renderStateAuditSummary(state.audit);
    }

    private _renderStateAuditSummary(audit: AuditMetrics | undefined): void {
      if (!audit) return;
      this._dom.setText('audTotal', String(audit.totalEventos || 0));
      this._dom.setText('audFailures', String(audit.falhas || 0));
      this._dom.setText('audRootHash', audit.rootHash ? `${String(audit.rootHash).slice(0, 14)}...` : 'Raiz: —');
      if (audit.sessionId) this._dom.setText('audSessionId', audit.sessionId);
    }

    async load(): Promise<void> {
      if (this._paused) return;
      const res = await this._ipc.call<AuditEventsResponse>(null, 'auditoriaEventos', this._buildQueryPayload());
      if (!res) return;
      const events = this._applyClearWindow(res.events || []);
      this._eventsCache = events;
      this._renderMetrics(events, res.metrics || {});
      this._renderEventList(events);
    }

    private _buildQueryPayload(): AuditQueryPayload {
      const query = (this._dom.byId<HTMLInputElement>('auditFilter')!.value || '').trim();
      return {
        limit: 200,
        type: this._typeFilter || undefined,
        category: this._typeFilter || undefined,
        level: this._levelFilter || undefined,
        query: query || undefined,
        search: query || undefined,
      };
    }

    private _applyClearWindow(rawList: AuditEventRaw[]): AuditEventRaw[] {
      if (!this._clearedAfterId && !this._clearedAfterTs) return rawList;
      const idx = this._clearedAfterId
        ? rawList.findIndex((e) => String(e.id) === this._clearedAfterId)
        : -1;
      if (idx !== -1) return rawList.slice(0, idx);
      return rawList.filter((e) => (Number(e.ts) || 0) > (this._clearedAfterTs || 0));
    }

    private _renderMetrics(events: AuditEventRaw[], metrics: AuditMetrics): void {
      const total = metrics.totalEventos || 0;
      const pct = total ? Math.round(((metrics.verificados || 0) / total) * 100) : 100;
      this._dom.setText('audTotal', String(metrics.totalEventos ?? events.length));
      this._dom.setText('audFailures', String(metrics.falhas ?? 0));
      if (metrics.sessionId) this._dom.setText('audSessionId', metrics.sessionId);
      this._dom.setText('audIntegrity', `${pct}%`);
      this._dom.setText('audRootHash', metrics.rootHash ? `${String(metrics.rootHash).slice(0, 14)}...` : 'Raiz: —');
      this._dom.setText('cntAudAll', String(total));
      this._dom.setText('cntAudWarn', String(metrics.warn || 0));
      this._dom.setText('cntAudErr', String(metrics.falhas || 0));
    }

    private _renderEventList(events: AuditEventRaw[]): void {
      const listEl = this._dom.byId('auditList');
      if (!listEl) return;
      if (!events.length) {
        listEl.replaceChildren(this._buildEmptyState());
        this.selectEvent(null);
        return;
      }
      const frag = document.createDocumentFragment();
      for (const rawEv of events) frag.appendChild(this._buildEventRow(rawEv));
      listEl.replaceChildren(frag);
      if (this._autoScroll) listEl.scrollTop = listEl.scrollHeight;
      const active = events.find((e) => String(e.id) === this._selectedId) || events[0];
      this.selectEvent(active);
    }

    private _buildEmptyState(): HTMLElement {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = 'Nenhum evento de auditoria encontrado.';
      return p;
    }

    private _buildEventRow(rawEv: AuditEventRaw): HTMLElement {
      const ev = AuditView.normalizeEvent(rawEv)!;
      const expanded = this._expandedIds.has(ev.id);
      const wrap = document.createElement('div');
      wrap.className = 'aud-entry-wrap';
      wrap.dataset.id = ev.id;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'aud-row' + (ev.id === this._selectedId ? ' active' : '');
      btn.dataset.id = ev.id;
      btn.setAttribute('aria-expanded', String(expanded));
      btn.append(
        Icons.chevronRight('ico-13 aud-chevron'),
        this._makeSpan('aud-ts', `[${new Date(ev.ts).toLocaleTimeString('pt-BR')}]`),
        this._makeSpan(`aud-lvl${LEVEL_CLASS[ev.level] || ''}`, `[${ev.level}]`),
        this._makeSpan(`aud-cat${AuditView.categoryClass(ev.category)}`, `[${ev.category}]`),
        this._makeSpan('aud-det', ev.detail)
      );
      btn.onclick = () => this._onRowClick(rawEv, ev.id, wrap, btn);

      wrap.append(btn, this._buildRowAccordion(ev, expanded));
      return wrap;
    }

    private _onRowClick(rawEv: AuditEventRaw, id: string, wrap: HTMLElement, btn: HTMLButtonElement): void {
      const nextExpanded = !this._expandedIds.has(id);
      if (nextExpanded) this._expandedIds.add(id);
      if (!nextExpanded) this._expandedIds.delete(id);
      btn.setAttribute('aria-expanded', String(nextExpanded));
      const panel = wrap.querySelector('.aud-row-accordion');
      if (panel) panel.classList.toggle('hidden', !nextExpanded);
      this.selectEvent(rawEv);
    }

    private _buildRowAccordion(ev: NormalizedAuditEvent, expanded: boolean): HTMLElement {
      const panel = document.createElement('div');
      panel.className = `aud-row-accordion${expanded ? '' : ' hidden'}`;
      const grid = document.createElement('div');
      grid.className = 'aud-acc-grid';
      grid.append(
        this._buildAccItem('Nonce', ev.meta.nonce || '—'),
        this._buildAccItem('Tag GCM / MAC', ev.meta.mac || ev.hmac || '—'),
        this._buildAccItem('Merkle PrevHash', ev.prevHash || 'GENESIS'),
        this._buildAccItem('Hash SHA-256', ev.hash || '—'),
        this._buildAccItem('Algoritmo / Bloco', `${ev.meta.algorithm || 'AES-256-GCM'} · ${ev.meta.chunkId || '#' + ev.id}`)
      );
      panel.appendChild(grid);
      return panel;
    }

    private _buildAccItem(label: string, value: string): HTMLElement {
      const cell = document.createElement('div');
      cell.className = 'aud-acc-item';
      const lbl = this._makeSpan('aud-acc-lbl', label);
      const val = this._makeSpan('aud-acc-val mono-xs', value);
      cell.append(lbl, val);
      return cell;
    }

    private _makeSpan(className: string, text: string): HTMLSpanElement {
      const el = document.createElement('span');
      el.className = className;
      el.textContent = text;
      return el;
    }

    selectEvent(rawEv: AuditEventRaw | null | undefined): void {
      const ev = AuditView.normalizeEvent(rawEv);
      this._selectedId = ev ? ev.id : null;
      this._dom.toggleHidden('audInspStatus', true);
      if (!ev) {
        this._clearInspector();
        return;
      }
      this._populateInspector(ev);
    }

    private _clearInspector(): void {
      this._dom.setText('audInspId', '—');
      this._dom.setText('audInspType', 'Selecione um evento na lista');
      this._dom.setText('audInspDetail', '—');
      this._dom.setText('audInspHash', '—');
      this._dom.setText('audInspPrevHash', '—');
      this._dom.byId<HTMLButtonElement>('btnAuditVerifyItem')!.disabled = true;
    }

    private _populateInspector(ev: NormalizedAuditEvent): void {
      const idLabel = ev.meta && ev.meta.chunkId ? ev.meta.chunkId : `#EVT-${ev.id}`;
      this._dom.setText('audInspId', idLabel);
      this._dom.setText('audInspType', `${ev.meta.algorithm || 'AES-256-GCM'} · [${ev.category}] · ${new Date(ev.ts).toLocaleString('pt-BR')}`);
      this._dom.setText('audInspDetail', this._formatEventDetail(ev));
      this._dom.setText('audInspHash', ev.hash);
      this._dom.setText('audInspPrevHash', ev.prevHash);
      this._dom.byId<HTMLButtonElement>('btnAuditVerifyItem')!.disabled = false;
      for (const row of this._dom.queryAll('.aud-row')) {
        row.classList.toggle('active', row.dataset.id === ev.id);
      }
    }

    private _formatEventDetail(ev: NormalizedAuditEvent): string {
      const parts = [ev.detail];
      if (ev.meta.chunkSize) parts.push(`Tamanho: ${Formatters.bytes(ev.meta.chunkSize)}`);
      if (ev.meta.mac) parts.push(`MAC: ${ev.meta.mac}`);
      if (ev.meta.nonce) parts.push(`Nonce: ${ev.meta.nonce}`);
      return parts.join(' · ');
    }

    private _bindFilters(): void {
      for (const btn of this._dom.queryAll('#audFilters .filter-btn')) {
        btn.addEventListener('click', () => this._selectFilter(btn));
      }
      this._dom.byId('auditFilter')!.addEventListener('input', () => this.load());
    }

    private _selectFilter(activeBtn: HTMLElement): void {
      for (const btn of this._dom.queryAll('#audFilters .filter-btn')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      this._typeFilter = activeBtn.dataset.tipo || '';
      this._levelFilter = activeBtn.dataset.level || '';
      this.load();
    }

    private _bindControls(): void {
      this._dom.byId('btnAudAutoScroll')!.onclick = () => this._toggleAutoScroll();
      this._dom.byId('btnAudPause')!.onclick = () => this._togglePause();
      this._dom.byId('btnAudClear')!.onclick = () => this._clearEvents();
      this._dom.byId('btnAudCopyLines')!.onclick = () => this._copyLines();
      this._dom.byId('btnAuditVerify')!.onclick = () => this._verifyChain();
      this._dom.byId('btnAuditVerifyItem')!.onclick = () => this._verifySelectedItem();
      this._dom.byId('btnAuditExport')!.onclick = () => this._exportAudit();
      this._bindExportMenu();
    }

    private _bindExportMenu(): void {
      const trigger = this._dom.byId('btnAuditExportMenu');
      const menu = this._dom.byId('auditExportMenu');
      if (!trigger || !menu) return;
      trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        const isOpen = menu.classList.toggle('hidden') === false;
        trigger.setAttribute('aria-expanded', String(isOpen));
      });
      for (const btn of this._dom.queryAll('[data-export-format]', menu)) {
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          menu.classList.add('hidden');
          trigger.setAttribute('aria-expanded', 'false');
          void this._exportAudit(btn.dataset.exportFormat || 'merkle');
        });
      }
      document.addEventListener('click', (event) => {
        if (!menu.contains(event.target as Node) && event.target !== trigger) {
          menu.classList.add('hidden');
          trigger.setAttribute('aria-expanded', 'false');
        }
      });
    }

    private _toggleAutoScroll(): void {
      this._autoScroll = !this._autoScroll;
      this._dom.byId('btnAudAutoScroll')!.classList.toggle('active', this._autoScroll);
      if (!this._autoScroll) return;
      const list = this._dom.byId('auditList');
      if (!list) return;
      list.scrollTop = list.scrollHeight;
    }

    private _togglePause(): void {
      this._paused = !this._paused;
      this._dom.byId('btnAudPause')!.classList.toggle('active', this._paused);
      if (!this._paused) this.load();
    }

    private _clearEvents(): void {
      if (this._eventsCache.length) {
        const top = this._eventsCache[0];
        this._clearedAfterId = top.id != null ? String(top.id) : null;
        this._clearedAfterTs = Math.max(this._clearedAfterTs, Number(top.ts) || Date.now());
        this.load();
        return;
      }
      this._clearedAfterTs = Math.max(this._clearedAfterTs, Date.now());
      this.load();
    }

    private async _copyLines(): Promise<void> {
      const text = this._eventsCache.map((raw) => {
        const ev = AuditView.normalizeEvent(raw)!;
        return `[${new Date(ev.ts).toISOString()}] [${ev.level}] [${ev.category}] ${ev.detail} | Hash=${ev.hash}`;
      }).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        this._toast.show('Linhas de auditoria copiadas.');
      } catch {
        this._toast.show('Não foi possível copiar linhas.', true);
      }
    }

    private async _verifyChain(): Promise<void> {
      const res = await this._ipc.call<AuditVerifyResult>(this._dom.byId('btnAuditVerify'), 'auditoriaVerificar');
      if (!res) return;
      const ok = res.ok ?? res.valid;
      const count = res.checked ?? res.total ?? 0;
      this._toast.show(ok ? `Cadeia SHA-256 íntegra (${count} eventos).` : 'Falha na integridade da cadeia!', !ok);
      this.load();
    }

    private async _verifySelectedItem(): Promise<void> {
      if (!this._selectedId) return;
      const res = await this._ipc.call<AuditVerifyResult>(this._dom.byId('btnAuditVerifyItem'), 'auditoriaVerificar', this._selectedId);
      if (!res) return;
      const ok = res.ok ?? res.valid;
      const statusEl = this._dom.byId('audInspStatus');
      if (!statusEl) return;
      statusEl.classList.remove('hidden');
      statusEl.textContent = ok
        ? `Prova de Merkle válida em ${new Date(res.checkedAt ?? Date.now()).toLocaleTimeString('pt-BR')}`
        : 'Prova criptográfica inválida!';
      this._toast.show(ok ? `Evento #${res.id} verificado.` : `Falha ao verificar #${res.id}.`, !ok);
    }

    private async _exportAudit(format?: string): Promise<void> {
      const payload = format ? { format } : undefined;
      const res = payload
        ? await this._ipc.call<AuditExportResult>(this._dom.byId('btnAuditExport'), 'auditoriaExportar', payload)
        : await this._ipc.call<AuditExportResult>(this._dom.byId('btnAuditExport'), 'auditoriaExportar');
      if (res && !res.cancelled) {
        this._toast.show(`Auditoria exportada em ${res.fileName} (${res.count} eventos).`);
      }
    }

    static formatDuration(sessionStartedAt?: number): string {
      if (!sessionStartedAt) return '00m 00s';
      const sec = Math.max(0, Math.floor((Date.now() - sessionStartedAt) / 1000));
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      return `${mm}m ${ss}s`;
    }

    static categoryClass(category?: string): string {
      const low = String(category || '').toLowerCase();
      if (low.includes('mtproto')) return ' mtproto';
      if (low.includes('merkle')) return ' merkle';
      if (low.includes('win')) return ' winfsp';
      return '';
    }

    static normalizeEvent(ev: AuditEventRaw | null | undefined): NormalizedAuditEvent | null {
      if (!ev) return null;
      return {
        id: String(ev.id),
        ts: ev.timestamp || ev.ts || Date.now(),
        level: AuditView.inferLevel(ev),
        category: ev.category || ev.type || 'CRYPTO',
        detail: ev.message || ev.detail || '—',
        hash: ev.eventHash || ev.hash || '—',
        prevHash: ev.prevHash || 'GENESIS',
        hmac: ev.hmac || '',
        meta: ev.metadata || ev.meta || {},
        verified: ev.verified !== false,
      };
    }

    static inferLevel(ev: AuditEventRaw): string {
      if (ev.level) return ev.level;
      if (ev.verified === false || /FAIL|ERRO/i.test(ev.type || '')) return 'ERR';
      if (/WARN/i.test(ev.type || '')) return 'WARN';
      return 'OK';
    }
  }
}