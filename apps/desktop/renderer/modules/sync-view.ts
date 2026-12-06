// TypeScript (Browser), renderer/modules/sync-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  const KIND_LABELS: Record<string, string> = { salvas: 'Mensagens Salvas', canal: 'Canal', grupo: 'Grupo' };

  function resolveCategoryIcon(category?: string): SVGElement {
    const key = String(category || '').toLowerCase();
    if (key.includes('foto')) return Icons.image('ico-15 text-cyan');
    if (key.includes('video') || key.includes('vídeo')) return Icons.video('ico-15 text-lav');
    if (key.includes('compact')) return Icons.archive('ico-15 text-muted');
    return Icons.file('ico-15 text-cyan');
  }

  export class SyncView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _chats: ChatInfo[] | null;
    private _foldersSignature: string;

    constructor({ dom, ipc, toast, store }: RendererViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._chats = null;
      this._foldersSignature = '';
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
      this._dom.byId<HTMLInputElement>('optSyncAuto')!.onchange = () => this._ipc.call(null, 'salvarSync', { conversas: [], auto: this._dom.byId<HTMLInputElement>('optSyncAuto')!.checked });
      this._dom.byId('btnSyncNow')!.onclick = () => this._syncNow();
      this._dom.byId('btnCheckPending')!.onclick = () => this._checkPending();
      this._dom.byId('btnSyncPending')!.onclick = () => this._dom.byId('btnSyncNow')!.click();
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
      this._renderFolders(state.sync.pastas || []);
      this._renderPendingFiles(state.sync.faltantesSync, state.sync.rodando, (state.telemetry && state.telemetry.transferSpeedBps) || 0);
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
      this._chats = res;
      this._renderChats();
    }

    private _renderMetaStrip(state: RendererState): void {
      const t = state.telemetry || {};
      const speed = t.transferSpeedBps ? `${Formatters.bytes(t.transferSpeedBps)}/s` : '0 B/s';
      const lat = t.pingMs != null ? `${t.pingMs}ms` : '—';
      this._dom.setText('syncStripMeta', `Sessão: ${t.dcLabel || '—'} • Latência: ${lat} • Velocidade: ${speed}`);
    }

    private _resolveBaseDriveLabel(state: RendererState): string {
      if (state.mounted?.mode === 'cfapi' && state.mounted.mountPath) return state.mounted.mountPath;
      if (state.mountMode === 'cfapi' && state.syncRootPath) return state.syncRootPath;
      const dl = (state.mounted && state.mounted.letter) || state.letter || 'T';
      return `${dl}:\\`;
    }

    private _renderDriveSummary(state: RendererState): void {
      const base = this._resolveBaseDriveLabel(state);
      this._dom.setText('syncDrivePath', `em ${base}`);
      this._dom.setText('syncBreadDrive', base);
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
      this._dom.byId<HTMLButtonElement>('btnSyncNow')!.disabled = !!sy.rodando;
      this._updateSelectedCount(sy.marcadas || 0);
      const autoChk = this._dom.byId<HTMLInputElement>('optSyncAuto')!;
      if (document.activeElement !== autoChk) autoChk.checked = sy.auto;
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
      if (btn) btn.disabled = !!syncRunning;
      const list = this._dom.byId('pendingSyncList');
      if (!list) return;
      if (!fsData) {
        this._dom.setText('pendingSyncBadge', '0 faltantes (0 B)');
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
      for (const item of items) frag.appendChild(this._buildPendingRow(item, rateBps));
      list.replaceChildren(frag);
    }

    private _buildPendingRow(item: PendingFileItem, rateBps = 0): HTMLElement {
      const row = document.createElement('div');
      row.className = 'pending-row';
      row.append(this._buildPendingLeft(item), this._buildPendingRight(item, rateBps));
      return row;
    }

    private _buildPendingLeft(item: PendingFileItem): HTMLElement {
      const left = document.createElement('div');
      left.className = 'pending-left';
      const ico = document.createElement('div');
      ico.className = 'pending-ico';
      ico.appendChild(resolveCategoryIcon(item.category));
      const info = document.createElement('div');
      info.className = 'pending-info';
      const name = document.createElement('span');
      name.className = 'pending-name';
      name.textContent = item.name || item.title || `msg_${item.msgId || item.id}`;
      const source = document.createElement('span');
      source.className = 'pending-source';
      source.textContent = `${item.conversa || item.title || 'Conversa'} · ${item.category || 'Outros'}`;
      info.append(name, source);
      left.append(ico, info);
      return left;
    }

    private _buildPendingRight(item: PendingFileItem, rateBps = 0): HTMLElement {
      const right = document.createElement('div');
      right.className = 'pending-right';
      const size = document.createElement('span');
      size.className = 'pending-size';
      size.textContent = Formatters.bytes(item.size || 0);
      if (rateBps > 0) {
        const eta = document.createElement('span');
        eta.className = 'pending-eta';
        eta.textContent = `~${Formatters.eta((item.size || 0) / rateBps)}`;
        right.append(size, eta);
      } else {
        right.append(size);
      }
      const status = document.createElement('span');
      status.className = 'pending-status';
      status.textContent = 'Pendente de índice';
      right.append(status);
      return right;
    }

    private _renderFolders(folders: FolderInfo[]): void {
      this._dom.setText('nSyncFolders', `${folders.length} MAPEADO${folders.length === 1 ? '' : 'S'}`);
      const sig = JSON.stringify(folders);
      if (sig === this._foldersSignature) return;
      this._foldersSignature = sig;
      const el = this._dom.byId('folderList');
      if (!el) return;
      if (!folders.length) {
        el.replaceChildren(this._emptyParagraph('Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const folder of folders) frag.appendChild(this._buildFolderCard(folder));
      el.replaceChildren(frag);
    }

    private _buildFolderCard(folder: FolderInfo): HTMLElement {
      const card = document.createElement('div');
      card.className = 'folder-card';
      card.append(this._buildFolderLeft(folder), this._buildFolderRight(folder));
      return card;
    }

    private _buildFolderLeft(folder: FolderInfo): HTMLElement {
      const left = document.createElement('div');
      left.className = 'folder-card-left';
      const ico = document.createElement('div');
      ico.className = 'folder-ico';
      ico.appendChild(Icons.shieldLock());
      const info = document.createElement('div');
      info.className = 'folder-info';
      const title = document.createElement('b');
      title.textContent = folder.path.slice(1) + (folder.title && folder.title !== folder.path.slice(1) ? ` (${folder.title})` : '');
      const idSub = document.createElement('small');
      idSub.textContent = `ID: ${folder.chave || folder.channelId || 'canal'} · Canal E2EE`;
      const cnt = document.createElement('small');
      cnt.className = 'folder-cnt';
      // "842 arquivos (28.4 GB)" — only append the size when the index has one.
      const size = typeof folder.bytes === 'number' && folder.bytes > 0
        ? ` (${Formatters.bytes(folder.bytes)})`
        : '';
      cnt.textContent = `${folder.arquivos || 0} arquivo(s)${size}`;
      info.append(title, idSub, cnt);
      left.append(ico, info);
      return left;
    }

    private _buildFolderRight(folder: FolderInfo): HTMLElement {
      const right = document.createElement('div');
      right.className = 'folder-card-right';
      right.append(this._buildFolderStatusPill(folder), this._buildFolderActions(folder));
      return right;
    }

    private _buildFolderStatusPill(folder: FolderInfo): HTMLElement {
      const pill = document.createElement('span');
      pill.className = folder.apagado ? 'badge-err-sm' : 'badge-green-sm';
      if (!folder.apagado && !folder.off) {
        const dot = document.createElement('span');
        dot.className = 'dot-green-sm';
        pill.appendChild(dot);
      }
      const txt = document.createElement('span');
      txt.textContent = folder.apagado ? 'Canal apagado' : (folder.off ? 'Fora da unidade' : 'Sincronizado');
      pill.appendChild(txt);
      return pill;
    }

    private _buildFolderActions(folder: FolderInfo): HTMLElement {
      const acts = document.createElement('div');
      acts.className = 'folder-actions';
      if (folder.off && !folder.apagado) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sec';
        btn.textContent = 'Trazer de volta';
        btn.onclick = () => this._reactivateFolder(btn, folder.chave);
        acts.appendChild(btn);
        return acts;
      }
      acts.append(
        this._buildSmallIconBtn('Abrir pasta no Windows', Icons.folder('ico-15'), () => this._ipc.raw.abrirUnidade()),
        this._buildSmallIconBtn('Detalhes do canal', Icons.moreVert('ico-15')),
      );
      return acts;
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
      for (const chat of visible) frag.appendChild(this._buildChatRow(chat));
      listEl.replaceChildren(frag);
      this._refreshChatCounts();
    }

    private _buildChatRow(chat: ChatInfo): HTMLElement {
      const label = document.createElement('label');
      label.className = 'chat-item' + (chat.on ? '' : ' unselected');
      const dirLbl = document.createElement('span');
      dirLbl.className = 'chat-right-lbl';
      dirLbl.textContent = chat.kind === 'salvas' ? 'E2EE' : (chat.on ? 'Ativo' : 'Pausado');
      label.append(this._buildChatLeft(chat, label), dirLbl);
      return label;
    }

    private _buildChatLeft(chat: ChatInfo, rowLabel: HTMLElement): HTMLElement {
      const left = document.createElement('div');
      left.className = 'chat-left';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = !!chat.on;
      chk.onchange = (e) => this._toggleChat(chat, rowLabel, (e.target as HTMLInputElement).checked);
      left.append(chk, this._buildChatAvatar(chat), this._buildChatInfo(chat));
      return left;
    }

    private _toggleChat(chat: ChatInfo, rowLabel: HTMLElement, checked: boolean): void {
      chat.on = checked;
      rowLabel.classList.toggle('unselected', !chat.on);
      this._refreshChatCounts();
    }

    private _buildChatAvatar(chat: ChatInfo): HTMLElement {
      const av = document.createElement('div');
      const suffix = chat.kind === 'grupo' ? ' group' : (chat.kind === 'canal' ? ' channel' : '');
      av.className = `chat-avatar${suffix}`;
      if (chat.kind === 'grupo') {
        av.appendChild(Icons.groups());
        return av;
      }
      if (chat.kind === 'canal') {
        av.appendChild(Icons.lan());
        return av;
      }
      av.textContent = SyncView.initials(chat.title);
      return av;
    }

    private _buildChatInfo(chat: ChatInfo): HTMLElement {
      const info = document.createElement('div');
      info.className = 'chat-info';
      const topRow = document.createElement('div');
      topRow.className = 'chat-top-row';
      const titleEl = document.createElement('span');
      titleEl.className = 't';
      titleEl.textContent = chat.title;
      const badge = document.createElement('span');
      badge.className = 'chat-badge' + (chat.kind === 'salvas' ? ' prio' : '');
      badge.textContent = chat.kind === 'salvas' ? 'Prioritário' : (KIND_LABELS[chat.kind] || 'Chat');
      topRow.append(titleEl, badge);
      const sub = document.createElement('span');
      sub.className = 'chat-sub';
      const parts = [KIND_LABELS[chat.kind] || 'Chat', chat.kind !== 'salvas' && chat.criador ? 'seu' : '', chat.jaSincronizada ? 'sincronizada' : 'pronta para sync'].filter(Boolean);
      sub.textContent = parts.join(' · ');
      info.append(topRow, sub);
      return info;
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

    private async _saveChats(): Promise<void> {
      if (!this._chats) return;
      const res = await this._ipc.call(this._dom.byId('btnSaveChats'), 'salvarSync', { conversas: this._selectedPayload() });
      if (res) this._toast.show('Escolha salva.');
    }

    private async _syncNow(): Promise<void> {
      if (this._chats && !(await this._ipc.call(this._dom.byId('btnSyncNow'), 'salvarSync', { conversas: this._selectedPayload() }))) return;
      if (this._chats && !this._chats.some((c) => c.on)) return this._toast.show('Marque pelo menos uma conversa.', true);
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
      this._renderPendingFiles(res, running, rate);
      this._toast.show(res.totalFaltantes ? `${res.totalFaltantes} arquivo(s) faltante(s) encontrado(s).` : 'Nenhum arquivo faltante.');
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
      const base = state ? this._resolveBaseDriveLabel(state) : 'T:\\';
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

    private _buildSmallIconBtn(title: string, icon: SVGElement, onClick?: () => void): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm';
      btn.title = title;
      btn.appendChild(icon);
      if (onClick) btn.onclick = onClick;
      return btn;
    }

    private _emptyParagraph(text: string): HTMLElement {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = text;
      return p;
    }

    static initials(title?: string): string {
      const parts = String(title || '?').trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return String(title || '?').slice(0, 2).toUpperCase();
    }
  }
}