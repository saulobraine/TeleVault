// JavaScript (Browser), renderer/modules/sync-view.js, TeleVault Renderer
(function initSyncViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});
  const { Formatters, Icons } = UI;

  const KIND_LABELS = { salvas: 'Mensagens Salvas', canal: 'Canal', grupo: 'Grupo' };
  const CATEGORY_ICONS = {
    Fotos: '📷',
    Videos: '🎬',
    Vídeos: '🎬',
    Musicas: '🎵',
    Músicas: '🎵',
    Documentos: '📄',
    Programas: '⚡',
    Compactados: '📦',
  };

  class SyncView {
    constructor({ dom, ipc, toast, store }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._chats = null;
      this._foldersSignature = '';
    }

    get hasLoadedChats() {
      return !!this._chats;
    }

    bind() {
      this._dom.byId('chatFilter').addEventListener('input', () => { if (this._chats) this._renderChats(); });
      this._dom.byId('btnSelectOwn').onclick = () => this._selectOwnChats();
      this._dom.byId('btnUnselectAll').onclick = () => this._unselectAllChats();
      this._dom.byId('btnCancelQr').onclick = () => this.loadChats();
      this._dom.byId('btnSaveChats').onclick = () => this._saveChats();
      this._dom.byId('optSyncAuto').onchange = () => this._ipc.call(null, 'salvarSync', { conversas: [], auto: this._dom.byId('optSyncAuto').checked });
      this._dom.byId('btnSyncNow').onclick = () => this._syncNow();
      this._dom.byId('btnCheckPending').onclick = () => this._checkPending();
      this._dom.byId('btnSyncPending').onclick = () => this._dom.byId('btnSyncNow').click();
      this._dom.byId('btnFetchChanges').onclick = () => this._fetchChanges();
      this._dom.byId('btnCreateFolderChannel').onclick = () => this._createFolderChannel();
      this._dom.byId('btnCopySyncPath').onclick = () => this._copySyncPath();
      this._dom.byId('btnOpenSyncPath').onclick = () => this._ipc.raw.abrirUnidade();
    }

    render(state) {
      this._renderMetaStrip(state);
      this._renderDriveSummary(state);
      this._renderCategories(state.telemetry && state.telemetry.categories);
      if (!state.sync) return;
      this._renderSyncStatus(state.sync);
      this._renderFolders(state.sync.pastas || []);
      this._renderPendingFiles(state.sync.faltantesSync, state.sync.rodando);
    }

    ensureChatsLoaded() {
      if (!this._chats) this.loadChats();
    }

    async loadChats() {
      const listEl = this._dom.byId('chatList');
      listEl.replaceChildren(this._emptyParagraph('Carregando suas conversas...'));
      const res = await this._ipc.call(null, 'conversas');
      if (!res) {
        listEl.replaceChildren(this._emptyParagraph('Não consegui carregar as conversas.'));
        return;
      }
      this._chats = res;
      this._renderChats();
    }

    _renderMetaStrip(state) {
      const t = state.telemetry || {};
      const speed = t.transferSpeedBps ? `${Formatters.bytes(t.transferSpeedBps)}/s` : '0 B/s';
      const lat = t.pingMs != null ? `${t.pingMs}ms` : '—';
      this._dom.setText('syncStripMeta', `Sessão: ${t.dcLabel || '—'} • Latência: ${lat} • Velocidade: ${speed}`);
    }

    _renderDriveSummary(state) {
      const dl = (state.mounted && state.mounted.letter) || state.letter || 'T';
      this._dom.setText('syncDrivePath', `em ${dl}:\\`);
      this._dom.setText('syncBreadDrive', `${dl}:\\`);
      if (state.stats) this._dom.setText('syncTotalCloud', `${Formatters.bytes(state.stats.bytes || 0)} / Ilimitado`);
    }

    _renderCategories(categories) {
      if (!categories) return;
      this._dom.setText('catPhotos', `${categories.fotos || 0} itens`);
      this._dom.setText('catVideos', `${categories.videos || 0} itens`);
      this._dom.setText('catAudio', `${categories.audio || 0} itens`);
      this._dom.setText('catDocs', `${categories.docs || 0} itens`);
      this._dom.setText('catBinaries', `${categories.binarios || 0} itens`);
      this._dom.setText('catOthers', `${categories.outros || 0} itens`);
    }

    _renderSyncStatus(sy) {
      this._dom.setText('syncStatus', this._formatSyncStatusText(sy));
      this._dom.toggleHidden('syncBar', !sy.rodando);
      this._dom.byId('btnSyncNow').disabled = !!sy.rodando;
      this._updateSelectedCount(sy.marcadas || 0);
      const autoChk = this._dom.byId('optSyncAuto');
      if (document.activeElement !== autoChk) autoChk.checked = sy.auto;
    }

    _formatSyncStatusText(sy) {
      if (sy.rodando) {
        const p = sy.progresso;
        return p ? `Sincronizando "${p.conversa}"... ${p.vistos} verificados, ${p.novos} novos` : 'Sincronizando...';
      }
      if (sy.ultimo) return `Última sincronização: ${Formatters.shortDate(sy.ultimo)} · ${sy.marcadas} conversa(s) marcada(s)`;
      return sy.marcadas
        ? `${sy.marcadas} conversa(s) marcada(s). Clique em Sincronizar agora.`
        : 'Ainda não sincronizado. Marque as conversas abaixo e clique em Sincronizar agora.';
    }

    _updateSelectedCount(count) {
      this._dom.setText('nSelectedChats', `${count} SELECIONADA${count === 1 ? '' : 'S'}`);
      this._dom.setText('syncFooterMonitor', `${count} conversa${count === 1 ? '' : 's'} monitorada${count === 1 ? '' : 's'} para novos arquivos`);
    }

    _renderPendingFiles(fsData, syncRunning) {
      const btn = this._dom.byId('btnSyncPending');
      if (btn) btn.disabled = !!syncRunning;
      const list = this._dom.byId('pendingSyncList');
      if (!fsData) {
        this._dom.setText('pendingSyncBadge', '0 faltantes (0 B)');
        this._dom.setText('pendingSyncSummary', 'Nenhuma verificação executada ainda.');
        list.replaceChildren(this._emptyParagraph('Clique em "Verificar agora" para listar arquivos ainda não indexados.'));
        return;
      }
      this._renderPendingData(fsData, list);
    }

    _renderPendingData(fsData, list) {
      const total = fsData.totalFaltantes || 0;
      const totalBytes = fsData.totalBytes || 0;
      const items = Array.isArray(fsData.itens) ? fsData.itens : [];
      this._dom.setText('pendingSyncBadge', `${total} faltante${total === 1 ? '' : 's'} (${Formatters.bytes(totalBytes)})`);
      this._dom.setText('pendingSyncSummary', total
        ? `${total} arquivo(s) pendente(s) · ${Formatters.bytes(totalBytes)} no total`
        : 'Tudo em dia: nenhum arquivo faltante nas conversas verificadas.');
      if (!items.length) {
        list.replaceChildren(this._emptyParagraph('Nenhum arquivo pendente de sincronização.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of items) frag.appendChild(this._buildPendingRow(item));
      list.replaceChildren(frag);
    }

    _buildPendingRow(item) {
      const row = document.createElement('div');
      row.className = 'pending-row';
      row.append(this._buildPendingLeft(item), this._buildPendingRight(item));
      return row;
    }

    _buildPendingLeft(item) {
      const left = document.createElement('div');
      left.className = 'pending-left';
      const ico = document.createElement('div');
      ico.className = 'pending-ico';
      ico.textContent = CATEGORY_ICONS[item.category] || '📄';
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

    _buildPendingRight(item) {
      const right = document.createElement('div');
      right.className = 'pending-right';
      const size = document.createElement('span');
      size.className = 'pending-size';
      size.textContent = Formatters.bytes(item.size || 0);
      const status = document.createElement('span');
      status.className = 'pending-status';
      status.textContent = 'Pendente de índice';
      right.append(size, status);
      return right;
    }

    _renderFolders(folders) {
      this._dom.setText('nSyncFolders', `${folders.length} MAPEADO${folders.length === 1 ? '' : 'S'}`);
      const sig = JSON.stringify(folders);
      if (sig === this._foldersSignature) return;
      this._foldersSignature = sig;
      const el = this._dom.byId('folderList');
      if (!folders.length) {
        el.replaceChildren(this._emptyParagraph('Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const folder of folders) frag.appendChild(this._buildFolderCard(folder));
      el.replaceChildren(frag);
    }

    _buildFolderCard(folder) {
      const card = document.createElement('div');
      card.className = 'folder-card';
      card.append(this._buildFolderLeft(folder), this._buildFolderRight(folder));
      return card;
    }

    _buildFolderLeft(folder) {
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
      cnt.textContent = `${folder.arquivos || 0} arquivo(s)`;
      info.append(title, idSub, cnt);
      left.append(ico, info);
      return left;
    }

    _buildFolderRight(folder) {
      const right = document.createElement('div');
      right.className = 'folder-card-right';
      right.append(this._buildFolderStatusPill(folder), this._buildFolderActions(folder));
      return right;
    }

    _buildFolderStatusPill(folder) {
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

    _buildFolderActions(folder) {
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

    async _reactivateFolder(btn, key) {
      const res = await this._ipc.call(btn, 'reativarPasta', key);
      if (res) this._toast.show('Pasta de volta na unidade. Os arquivos vão aparecendo.');
    }

    _renderChats() {
      const listEl = this._dom.byId('chatList');
      const query = this._dom.byId('chatFilter').value.trim().toLowerCase();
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

    _buildChatRow(chat) {
      const label = document.createElement('label');
      label.className = 'chat-item' + (chat.on ? '' : ' unselected');
      const dirLbl = document.createElement('span');
      dirLbl.className = 'chat-right-lbl';
      dirLbl.textContent = chat.kind === 'salvas' ? 'E2EE' : (chat.on ? 'Ativo' : 'Pausado');
      label.append(this._buildChatLeft(chat, label), dirLbl);
      return label;
    }

    _buildChatLeft(chat, rowLabel) {
      const left = document.createElement('div');
      left.className = 'chat-left';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = !!chat.on;
      chk.onchange = (e) => this._toggleChat(chat, rowLabel, e.target.checked);
      left.append(chk, this._buildChatAvatar(chat), this._buildChatInfo(chat));
      return left;
    }

    _toggleChat(chat, rowLabel, checked) {
      chat.on = checked;
      rowLabel.classList.toggle('unselected', !chat.on);
      this._refreshChatCounts();
    }

    _buildChatAvatar(chat) {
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

    _buildChatInfo(chat) {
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

    _refreshChatCounts() {
      if (!this._chats) return;
      const count = this._chats.filter((x) => x.on).length;
      this._updateSelectedCount(count);
    }

    _selectedPayload() {
      return (this._chats || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
    }

    _selectOwnChats() {
      if (!this._chats) return;
      for (const c of this._chats) c.on = c.kind === 'salvas' || c.criador;
      this._renderChats();
    }

    _unselectAllChats() {
      if (!this._chats) return;
      for (const c of this._chats) c.on = false;
      this._renderChats();
    }

    async _saveChats() {
      if (!this._chats) return;
      const res = await this._ipc.call(this._dom.byId('btnSaveChats'), 'salvarSync', { conversas: this._selectedPayload() });
      if (res) this._toast.show('Escolha salva.');
    }

    async _syncNow() {
      if (this._chats && !(await this._ipc.call(this._dom.byId('btnSyncNow'), 'salvarSync', { conversas: this._selectedPayload() }))) return;
      if (this._chats && !this._chats.some((c) => c.on)) return this._toast.show('Marque pelo menos uma conversa.', true);
      if (await this._ipc.call(this._dom.byId('btnSyncNow'), 'sincronizar')) {
        this._toast.show('Sincronizando... os arquivos vão aparecendo na pasta Telegram da unidade.');
      }
    }

    async _checkPending() {
      const res = await this._ipc.call(this._dom.byId('btnCheckPending'), 'verificarFaltantesSync');
      if (!res) return;
      const running = this._store.state && this._store.state.sync && this._store.state.sync.rodando;
      this._renderPendingFiles(res, running);
      this._toast.show(res.totalFaltantes ? `${res.totalFaltantes} arquivo(s) faltante(s) encontrado(s).` : 'Nenhum arquivo faltante.');
    }

    async _fetchChanges() {
      const res = await this._ipc.call(this._dom.byId('btnFetchChanges'), 'buscarMudancas');
      if (res !== null) this._toast.show(res === true ? 'Mudanças do outro computador aplicadas.' : 'Já está tudo igual.');
    }

    async _createFolderChannel() {
      const name = (this._dom.byId('inpNewFolderChannel').value || '').trim();
      if (!name) return this._toast.show('Informe um nome para a pasta/canal.', true);
      const res = await this._ipc.call(this._dom.byId('btnCreateFolderChannel'), 'criarCanalPasta', name);
      if (!res) return;
      this._dom.byId('inpNewFolderChannel').value = '';
      this._toast.show(`Canal privado "${name}" criado como pasta.`);
    }

    async _copySyncPath() {
      const state = this._store.state;
      const dl = (state && ((state.mounted && state.mounted.letter) || state.letter)) || 'T';
      const vol = (state && state.brand && state.brand.volumeLabel) || 'TeleVault';
      try {
        await navigator.clipboard.writeText(`${dl}:\\${vol}\\Telegram`);
        this._toast.show('Caminho copiado.');
      } catch {
        this._toast.show('Não foi possível copiar o caminho.', true);
      }
    }

    _buildSmallIconBtn(title, icon, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm';
      btn.title = title;
      btn.appendChild(icon);
      if (onClick) btn.onclick = onClick;
      return btn;
    }

    _emptyParagraph(text) {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = text;
      return p;
    }

    static initials(title) {
      const parts = String(title || '?').trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return String(title || '?').slice(0, 2).toUpperCase();
    }
  }

  UI.SyncView = SyncView;
})(window);
