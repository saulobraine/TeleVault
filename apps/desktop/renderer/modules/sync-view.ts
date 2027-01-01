// TypeScript (Browser), renderer/modules/sync-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  export class SyncView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _chats: ChatInfo[] | null;
    private _initialChats: ChatInfo[] | null;
    private _pendingFiles: PendingFiles | null;
    private _foldersSignature: string;
    private _onRecoverFolder?: (folder: FolderInfo) => void;

    constructor({ dom, ipc, toast, store }: RendererViewDeps, onRecoverFolder?: (folder: FolderInfo) => void) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._chats = null;
      this._initialChats = null;
      this._pendingFiles = null;
      this._foldersSignature = '';
      this._onRecoverFolder = onRecoverFolder;
    }

    get hasLoadedChats(): boolean {
      return !!this._chats;
    }

    bind(): void {
      this._dom.byId('chatFilter')!.addEventListener('input', () => { if (this._chats) this._renderChats(); });
      this._dom.byId('btnSelectOwn')!.onclick = () => this._selectOwnChats();
      this._dom.byId('btnUnselectAll')!.onclick = () => this._unselectAllChats();
      this._dom.byId('btnCancelQr')!.onclick = () => this.loadChats();
      this._dom.byId('btnSaveChats')!.onclick = () => this._saveChats();
      this._dom.byId('btnCancelChanges')?.addEventListener('click', () => this._cancelChatChanges());
      this._dom.byId('btnClearCache')?.addEventListener('click', () => void this._clearCache());
      this._dom.byId('btnCloseChannelDetails')?.addEventListener('click', () => this._dom.byId<HTMLDialogElement>('sync-channel-details-dialog')?.close());
      this._dom.byId('btnCloseChannelDetailsFooter')?.addEventListener('click', () => this._dom.byId<HTMLDialogElement>('sync-channel-details-dialog')?.close());
      this._dom.byId('btnCloseSyncErrorDetails')?.addEventListener('click', () => this._dom.byId<HTMLDialogElement>('sync-error-details-dialog')?.close());
      this._dom.byId('btnCloseSyncErrorDetailsFooter')?.addEventListener('click', () => this._dom.byId<HTMLDialogElement>('sync-error-details-dialog')?.close());
      document.addEventListener('keydown', (event) => {
        const keyboard = event as KeyboardEvent;
        if (!keyboard.altKey || keyboard.key.toLowerCase() !== 'c' || document.getElementById('screenSync')?.classList.contains('hidden')) return;
        keyboard.preventDefault();
        this._dom.byId('btnClearCache')?.click();
      });
      this._dom.byId<HTMLInputElement>('optSyncAuto')!.onchange = () => this._ipc.call(null, 'salvarSync', { conversas: [], auto: this._dom.byId<HTMLInputElement>('optSyncAuto')!.checked });
      this._dom.byId<HTMLInputElement>('optSyncPause')!.onchange = () => this._ipc.call(null, 'definirPausaGlobal', this._dom.byId<HTMLInputElement>('optSyncPause')!.checked);
      this._dom.byId('btnSyncNow')!.onclick = () => this._syncNow();
      this._dom.byId('btnReviewSyncConflicts')?.addEventListener('click', () => this._reviewFirstConflict());
      this._dom.byId('btnCheckPending')!.onclick = () => this._checkPending();
      this._dom.byId('btnSyncPending')!.onclick = () => this._syncPending();
      this._dom.byId('btnFetchChanges')!.onclick = () => this._fetchChanges();
      this._dom.byId('btnCreateFolderChannel')!.onclick = () => this._createFolderChannel();
      this._dom.byId('btnCopySyncPath')!.onclick = () => this._copySyncPath();
      this._dom.byId('btnOpenSyncPath')!.onclick = () => this._ipc.raw.abrirUnidade();
    }

    render(state: RendererState): void {
      this._renderMetaStrip(state);
      this._renderDriveSummary(state);
      this._renderCategories(state.telemetry && state.telemetry.categories);
      if (!state.sync) return;
      this._renderSyncStatus(state.sync);
      this._renderFolders(state.sync.pastas || [], state.sync);
      this._pendingFiles = state.sync.faltantesSync || null;
      this._renderPendingFiles(this._pendingFiles, state.sync.rodando, (state.telemetry && state.telemetry.transferSpeedBps) || 0);
    }

    ensureChatsLoaded(): void {
      if (!this._chats) this.loadChats();
    }

    async loadChats(): Promise<void> {
      const listEl = this._dom.byId('chatList');
      if (!listEl) return;
      listEl.replaceChildren(this._emptyParagraph('Carregando suas conversas...'));
      const res = await this._ipc.call<ChatInfo[]>(null, 'conversas');
      if (!res) {
        listEl.replaceChildren(this._emptyParagraph('Não consegui carregar as conversas.'));
        return;
      }
      this._chats = res.map((chat) => ({ ...chat }));
      this._initialChats = res.map((chat) => ({ ...chat }));
      this._renderChats();
    }

    private _renderMetaStrip(state: RendererState): void {
      const t = state.telemetry || {};
      const speed = t.transferSpeedBps ? `${Formatters.bytes(t.transferSpeedBps)}/s` : '0 B/s';
      const lat = t.pingMs != null ? `${t.pingMs}ms` : '—';
      this._dom.setText('syncStripMeta', `Sessão: ${t.dcLabel || '—'} • Latência: ${lat} • Velocidade: ${speed}`);
    }

    private _resolveBaseDrivePath(state: RendererState): string {
      if (state.mounted?.mode === 'cfapi' && state.mounted.mountPath) return state.mounted.mountPath;
      if (state.mountMode === 'cfapi' && state.syncRootPath) return state.syncRootPath;
      const dl = (state.mounted && state.mounted.letter) || state.letter || 'T';
      return `${dl}:\\`;
    }

    private _renderDriveSummary(state: RendererState): void {
      const base = this._resolveBaseDrivePath(state);
      const label = state.mountMode === 'cfapi' || state.mounted?.mode === 'cfapi' ? 'TeleVault' : base;
      this._dom.setText('syncDrivePath', `em ${label}`);
      this._dom.setText('syncBreadDrive', label);
      const nativeRoot = state.mountMode === 'cfapi' || state.mounted?.mode === 'cfapi';
      const brandCrumb = this._dom.byId('brandDriveName');
      brandCrumb?.classList.toggle('hidden', nativeRoot);
      brandCrumb?.previousElementSibling?.classList.toggle('hidden', nativeRoot);
      if (state.stats) this._dom.setText('syncTotalCloud', `${Formatters.bytes(state.stats.bytes || 0)} / Ilimitado`);
    }

    private _renderCategories(categories: CategoryCounts | undefined): void {
      if (!categories) return;
      this._dom.setText('catPhotos', `${categories.fotos || 0} itens`);
      this._dom.setText('catVideos', `${categories.videos || 0} itens`);
      this._dom.setText('catAudio', `${categories.audio || 0} itens`);
      this._dom.setText('catDocs', `${categories.docs || 0} itens`);
      this._dom.setText('catBinaries', `${categories.binarios || 0} itens`);
      this._dom.setText('catOthers', `${categories.outros || 0} itens`);
    }

    private _renderSyncStatus(sy: SyncState): void {
      this._dom.setText('syncStatus', this._formatSyncStatusText(sy));
      this._dom.toggleHidden('syncBar', !sy.rodando);
      const syncNow = this._dom.byId<HTMLButtonElement>('btnSyncNow')!;
      const conflictBlocked = this._hasMergeConflict(sy);
      syncNow.disabled = !!sy.rodando || conflictBlocked;
      syncNow.setAttribute('aria-disabled', String(syncNow.disabled));
      syncNow.title = conflictBlocked ? 'Publicação bloqueada por conflito; revise os itens antes de sincronizar.' : sy.rodando ? 'Sincronização em andamento.' : 'Sincronizar agora';
      const syncNowLabel = syncNow.querySelector?.('span');
      if (syncNowLabel) syncNowLabel.textContent = conflictBlocked ? 'Sincronizar agora — bloqueado' : 'Sincronizar agora';
      this._updateSelectedCount(sy.marcadas || 0);
      const autoChk = this._dom.byId<HTMLInputElement>('optSyncAuto')!;
      if (document.activeElement !== autoChk) autoChk.checked = sy.auto;
      const pauseChk = this._dom.byId<HTMLInputElement>('optSyncPause')!;
      if (document.activeElement !== pauseChk) pauseChk.checked = !!sy.pausado;
    }

    private _hasMergeConflict(sync: SyncState | null | undefined): boolean {
      return Object.values(sync?.errosPorPasta || {}).some((error) => error?.kind === 'conflict');
    }

    private _formatSyncStatusText(sy: SyncState): string {
      if (sy.rodando) {
        const p = sy.progresso;
        return p ? `Sincronizando "${p.conversa}"... ${p.vistos} verificados, ${p.novos} novos` : 'Sincronizando...';
      }
      if (sy.ultimo) return `Última sincronização: ${Formatters.shortDate(sy.ultimo)} · ${sy.marcadas} conversa(s) marcada(s)`;
      return sy.marcadas
        ? `${sy.marcadas} conversa(s) marcada(s). Clique em Sincronizar agora.`
        : 'Ainda não sincronizado. Marque as conversas abaixo e clique em Sincronizar agora.';
    }

    private _updateSelectedCount(count: number): void {
      this._dom.setText('nSelectedChats', `${count} SELECIONADA${count === 1 ? '' : 'S'}`);
      this._dom.setText('syncFooterMonitor', `${count} conversa${count === 1 ? '' : 's'} monitorada${count === 1 ? '' : 's'} para novos arquivos`);
    }

    private _renderPendingFiles(fsData: PendingFiles | null | undefined, syncRunning: boolean | null | undefined, rateBps = 0): void {
      const btn = this._dom.byId<HTMLButtonElement>('btnSyncPending');
      if (btn) btn.disabled = !!syncRunning || !fsData || (Number(fsData.totalFaltantes) || 0) === 0;
      const checkBtn = this._dom.byId<HTMLButtonElement>('btnCheckPending');
      if (checkBtn) checkBtn.disabled = !!syncRunning;
      const list = this._dom.byId('pendingSyncList');
      if (!list) return;
      if (!fsData) {
        this._dom.setText('pendingSyncBadge', 'Não verificado');
        this._dom.setText('pendingSyncSummary', 'Nenhuma verificação executada ainda.');
        list.replaceChildren(this._emptyParagraph('Clique em "Verificar agora" para listar arquivos ainda não indexados.'));
        return;
      }
      this._renderPendingData(fsData, list, rateBps);
    }

    private _renderPendingData(fsData: PendingFiles, list: HTMLElement, rateBps = 0): void {
      const total = fsData.totalFaltantes || 0;
      const totalBytes = fsData.totalBytes || 0;
      const items = Array.isArray(fsData.itens) ? fsData.itens : [];
      this._dom.setText('pendingSyncBadge', `${total} faltante${total === 1 ? '' : 's'} (${Formatters.bytes(totalBytes)})`);
      const baseSummary = total
        ? `${total} arquivo(s) pendente(s) · ${Formatters.bytes(totalBytes)} no total`
        : 'Tudo em dia: nenhum arquivo faltante nas conversas verificadas.';
      const etaSuffix = total && rateBps > 0 ? ` . ~${Formatters.eta(totalBytes / rateBps)}` : '';
      this._dom.setText('pendingSyncSummary', baseSummary + etaSuffix);
      if (!items.length) {
        list.replaceChildren(this._emptyParagraph('Nenhum arquivo pendente de sincronização.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of items) frag.appendChild(buildPendingRow(item, rateBps));
      list.replaceChildren(frag);
    }

    private _renderFolders(folders: FolderInfo[], sync: SyncState): void {
      this._dom.setText('nSyncFolders', `${folders.length} MAPEADO${folders.length === 1 ? '' : 'S'}`);
      const conflicted = folders.filter((folder) => folder.chave && sync.errosPorPasta?.[folder.chave]?.kind === 'conflict');
      this._dom.toggleHidden('syncConflictBanner', conflicted.length === 0);
      if (conflicted.length > 0) {
        const message = `${conflicted.length} pasta(s) bloqueada(s). O estado local foi preservado; nenhum arquivo do escopo será sobrescrito. Revise os itens antes de tentar novamente.`;
        const messageHost = this._dom.byId('syncConflictBannerMessage');
        if (messageHost?.textContent !== message) this._dom.setText('syncConflictBannerMessage', message);
      }
      this._renderConflictItems(sync.mergeConflicts, sync.mergeReview);
      const sig = JSON.stringify({ folders, errors: sync.errosPorPasta || null });
      if (sig === this._foldersSignature) return;
      this._foldersSignature = sig;
      const el = this._dom.byId('folderList');
      if (!el) return;
      if (!folders.length) {
        el.replaceChildren(this._emptyParagraph('Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const folder of folders) {
        frag.appendChild(buildFolderCard(folder, () => this._ipc.raw.abrirUnidade(), (btn, key) => this._reactivateFolder(btn, key), (item) => this._showFolderDetails(item), sync, (item) => this._onRecoverFolder?.(item), (item) => this._showSyncErrorDetails(item)));
      }
      el.replaceChildren(frag);
    }

    private _renderConflictItems(items: MergeConflictReviewState[] | null | undefined, review?: MergeReviewState | null): void {
      const host = this._dom.byId('syncConflictItems');
      if (!host) return;
      host.replaceChildren();
      const conflicts = Array.isArray(items) ? items : [];
      host.classList.toggle('hidden', conflicts.length === 0 && !review?.stale);
      if (review?.stale) {
        const staleRow = document.createElement('li');
        const staleTitle = document.createElement('strong');
        staleTitle.textContent = 'Revisão desatualizada';
        const staleDetails = document.createElement('span');
        staleDetails.textContent = 'O índice local ou a base mudou desde a análise. Busque as alterações novamente antes de qualquer decisão.';
        staleRow.append(staleTitle, staleDetails);
        host.appendChild(staleRow);
      }
      for (const conflict of conflicts) {
        const row = document.createElement('li');
        const pathLabel = document.createElement('strong');
        pathLabel.textContent = conflict.path;
        const details = document.createElement('span');
        if (conflict.kind === 'meta') {
          details.textContent = `Metadados divergentes (${conflict.type}). Valores protegidos não são exibidos.`;
        } else {
          const describe = (side: MergeConflictSideState): string => {
            if (!side.present) return 'ausente';
            if (side.nodeType === 'file' && typeof side.size === 'number') return `presente · ${Formatters.bytes(side.size)}`;
            return 'presente';
          };
          details.textContent = `Local: ${describe(conflict.local)} · Nuvem: ${describe(conflict.remote)}. Nenhuma versão foi alterada.`;
        }
        row.append(pathLabel, details);
        host.appendChild(row);
      }
    }

    private _reviewFirstConflict(): void {
      const sync = this._store.state?.sync;
      if (!sync || !this._onRecoverFolder) return;
      const folder = (sync.pastas || []).find((item) => item.chave && sync.errosPorPasta?.[item.chave]?.kind === 'conflict');
      if (folder) this._onRecoverFolder(folder);
    }

    private _showFolderDetails(folder: FolderInfo): void {
      const dialog = this._dom.byId<HTMLDialogElement>('sync-channel-details-dialog');
      if (!dialog) return;
      this._dom.setText('sync-channel-details-title', folder.title || folder.path || 'Detalhes do canal');
      this._dom.setText('sync-channel-details-path', folder.path || '—');
      this._dom.setText('sync-channel-details-id', String(folder.chave || folder.channelId || '—'));
      this._dom.setText('sync-channel-details-files', String(folder.arquivos || 0));
      this._dom.setText('sync-channel-details-size', Formatters.bytes(Number(folder.bytes) || 0));
      this._dom.setText('sync-channel-details-status', folder.apagado ? 'Canal apagado' : folder.off ? 'Fora da unidade' : 'Sincronizado');
      if (!dialog.open) dialog.showModal();
    }

    private _showSyncErrorDetails(folder: FolderInfo): void {
      const error = folder.chave ? this._store.state?.sync?.errosPorPasta?.[folder.chave] : undefined;
      const dialog = this._dom.byId<HTMLDialogElement>('sync-error-details-dialog');
      if (!error || !dialog) return;
      this._dom.setText('sync-error-details-path', folder.path || '—');
      this._dom.setText('sync-error-details-kind', error.kind === 'conflict' ? 'Conflito bloqueante' : 'Falha de sincronização');
      this._dom.setText('sync-error-details-message', error.message || 'Detalhes indisponíveis.');
      this._dom.setText('sync-error-details-count', String(Math.max(1, Number(error.count) || 1)));
      this._dom.setText('sync-error-details-at', typeof error.at === 'number' && Number.isFinite(error.at) ? new Date(error.at).toLocaleString() : '—');
      this._dom.setText('sync-error-details-recovery', error.kind === 'conflict'
        ? 'Revise o conflito antes de publicar novamente.'
        : error.retryable ? 'Uma nova tentativa segura está disponível.' : 'Ação manual necessária antes de tentar novamente.');
      if (!dialog.open) dialog.showModal();
    }

    private async _reactivateFolder(btn: HTMLElement, key: string): Promise<void> {
      const res = await this._ipc.call(btn, 'reativarPasta', key);
      if (res) this._toast.show('Pasta de volta na unidade. Os arquivos vão aparecendo.');
    }

    private _renderChats(): void {
      if (!this._chats) return;
      const listEl = this._dom.byId('chatList');
      if (!listEl) return;
      const query = this._dom.byId<HTMLInputElement>('chatFilter')!.value.trim().toLowerCase();
      const visible = this._chats.filter((c) => !query || c.title.toLowerCase().includes(query));
      if (!visible.length) {
        listEl.replaceChildren(this._emptyParagraph('Nenhuma conversa encontrada.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const chat of visible) {
        frag.appendChild(buildChatRow(chat, (c, row, checked) => this._toggleChat(c, row, checked), SyncView.initials));
      }
      listEl.replaceChildren(frag);
      this._refreshChatCounts();
    }

    private _toggleChat(chat: ChatInfo, rowLabel: HTMLElement, checked: boolean): void {
      chat.on = checked;
      rowLabel.classList.toggle('unselected', !chat.on);
      const dirLbl = rowLabel.querySelector('.chat-right-lbl');
      if (dirLbl) dirLbl.textContent = chat.kind === 'salvas' ? 'E2EE' : (checked ? 'Ativo' : 'Pausado');
      this._refreshChatCounts();
    }

    private _refreshChatCounts(): void {
      if (!this._chats) return;
      const count = this._chats.filter((x) => x.on).length;
      this._updateSelectedCount(count);
    }

    private _selectedPayload(): ChatSelection[] {
      return (this._chats || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
    }

    private _selectOwnChats(): void {
      if (!this._chats) return;
      for (const c of this._chats) c.on = c.kind === 'salvas' || c.criador;
      this._renderChats();
    }

    private _unselectAllChats(): void {
      if (!this._chats) return;
      for (const c of this._chats) c.on = false;
      this._renderChats();
    }

    private _cancelChatChanges(): void {
      if (!this._initialChats) {
        void this.loadChats();
        return;
      }
      this._chats = this._initialChats.map((chat) => ({ ...chat }));
      this._renderChats();
      this._toast.show('Alterações descartadas.');
    }

    private async _saveChats(): Promise<void> {
      if (!this._chats) return;
      const res = await this._ipc.call(this._dom.byId('btnSaveChats'), 'salvarSync', { conversas: this._selectedPayload() });
      if (res) {
        this._initialChats = this._chats.map((chat) => ({ ...chat }));
        this._toast.show('Escolha salva.');
      }
    }

    private async _clearCache(): Promise<void> {
      if (!confirm('Limpar o cache local? Arquivos online-only poderão precisar ser baixados novamente.')) return;
      const button = this._dom.byId('btnClearCache');
      const result = this._ipc.raw.nvmeCacheClear
        ? await this._ipc.call(button, 'nvmeCacheClear')
        : await this._ipc.call(button, 'limparPrevias');
      if (result !== null) this._toast.show('Cache local limpo.');
    }

    private async _syncNow(): Promise<void> {
      if (this._hasMergeConflict(this._store.state?.sync)) {
        this._toast.show('Sincronização bloqueada por conflito. Revise os itens antes de tentar novamente.', true);
        return;
      }
      if (this._chats && !this._chats.some((c) => c.on)) return this._toast.show('Marque pelo menos uma conversa.', true);
      if (this._chats && !(await this._ipc.call(this._dom.byId('btnSyncNow'), 'salvarSync', { conversas: this._selectedPayload() }))) return;
      if (await this._ipc.call(this._dom.byId('btnSyncNow'), 'sincronizar')) {
        this._toast.show('Sincronizando... os arquivos vão aparecendo na pasta Telegram da unidade.');
      }
    }

    private async _checkPending(): Promise<void> {
      const res = await this._ipc.call<PendingFiles>(this._dom.byId('btnCheckPending'), 'verificarFaltantesSync');
      if (!res) return;
      const st = this._store.state;
      const running = st && st.sync && st.sync.rodando;
      const rate = (st && st.telemetry && st.telemetry.transferSpeedBps) || 0;
      this._pendingFiles = res;
      this._renderPendingFiles(res, running, rate);
      this._toast.show(res.totalFaltantes ? `${res.totalFaltantes} arquivo(s) faltante(s) encontrado(s).` : 'Nenhum arquivo faltante.');
    }

    private async _syncPending(): Promise<void> {
      const pending = this._pendingFiles || this._store.state?.sync?.faltantesSync;
      if (!pending) return this._toast.show('Verifique os arquivos faltantes antes de sincronizar.', true);
      if (!(Number(pending.totalFaltantes) > 0)) return this._toast.show('Não há arquivos faltantes para sincronizar.');
      const result = await this._ipc.call<number>(this._dom.byId('btnSyncPending'), 'sincronizarFaltantes');
      if (result !== null) {
        this._pendingFiles = null;
        this._toast.show(`Sincronização dos faltantes concluída: ${result} arquivo(s) novo(s).`);
      }
    }

    private async _fetchChanges(): Promise<void> {
      const res = await this._ipc.call<boolean | null>(this._dom.byId('btnFetchChanges'), 'buscarMudancas');
      if (res !== null) this._toast.show(res === true ? 'Mudanças do outro computador aplicadas.' : 'Já está tudo igual.');
    }

    private async _createFolderChannel(): Promise<void> {
      const name = (this._dom.byId<HTMLInputElement>('inpNewFolderChannel')!.value || '').trim();
      if (!name) return this._toast.show('Informe um nome para a pasta/canal.', true);
      const res = await this._ipc.call(this._dom.byId('btnCreateFolderChannel'), 'criarCanalPasta', name);
      if (!res) return;
      this._dom.byId<HTMLInputElement>('inpNewFolderChannel')!.value = '';
      this._toast.show(`Canal privado "${name}" criado como pasta.`);
    }

    private async _copySyncPath(): Promise<void> {
      const state = this._store.state;
      const base = state ? this._resolveBaseDrivePath(state) : 'T:\\';
      const vol = (state && state.brand && state.brand.volumeLabel) || 'TeleVault';
      const isCfapi = state?.mountMode === 'cfapi' || state?.mounted?.mode === 'cfapi';
      const target = isCfapi ? `${base.replace(/\\+$/, '')}\\Telegram` : `${base}${vol}\\Telegram`;
      try {
        await navigator.clipboard.writeText(target);
        this._toast.show('Caminho copiado.');
      } catch {
        this._toast.show('Não foi possível copiar o caminho.', true);
      }
    }

    private _emptyParagraph(text: string): HTMLElement {
      return syncEmptyParagraph(text);
    }

    static initials(title?: string): string {
      const parts = String(title || '?').trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return String(title || '?').slice(0, 2).toUpperCase();
    }
  }
}