// TypeScript (Browser), renderer/modules/sync-renderers.ts, TeleVault Renderer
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

  export function syncEmptyParagraph(text: string): HTMLElement {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = text;
    return p;
  }

  export function buildPendingRow(item: PendingFileItem, rateBps = 0): HTMLElement {
    const row = document.createElement('div');
    row.className = 'pending-row';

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

    const right = document.createElement('div');
    right.className = 'pending-right';
    const size = document.createElement('span');
    size.className = 'pending-size';
    size.textContent = Formatters.bytes(item.size || 0);
    right.append(size);
    if (rateBps > 0) {
      const eta = document.createElement('span');
      eta.className = 'pending-eta';
      eta.textContent = `~${Formatters.eta((item.size || 0) / rateBps)}`;
      right.append(eta);
    }
    const status = document.createElement('span');
    status.className = 'pending-status';
    status.textContent = 'Pendente de índice';
    right.append(status);

    row.append(left, right);
    return row;
  }

  function buildSmallIconBtn(title: string, icon: SVGElement, onClick?: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ico-btn-sm';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.appendChild(icon);
    if (onClick) btn.onclick = onClick;
    return btn;
  }

  export function buildFolderCard(
    folder: FolderInfo,
    onOpenDrive: () => void,
    onReactivate: (btn: HTMLElement, key: string) => void,
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'folder-card';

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
    const size = typeof folder.bytes === 'number' && folder.bytes > 0 ? ` (${Formatters.bytes(folder.bytes)})` : '';
    cnt.textContent = `${folder.arquivos || 0} arquivo(s)${size}`;
    info.append(title, idSub, cnt);
    left.append(ico, info);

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

    const acts = document.createElement('div');
    acts.className = 'folder-actions';
    if (folder.off && !folder.apagado) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sec';
      btn.textContent = 'Trazer de volta';
      btn.onclick = () => onReactivate(btn, folder.chave);
      acts.appendChild(btn);
    }
    if (!folder.off || folder.apagado) {
      acts.append(
        buildSmallIconBtn('Abrir pasta no Windows', Icons.folder('ico-15'), onOpenDrive),
        buildSmallIconBtn('Detalhes do canal', Icons.moreVert('ico-15')),
      );
    }

    const right = document.createElement('div');
    right.className = 'folder-card-right';
    right.append(pill, acts);
    card.append(left, right);
    return card;
  }

  export function buildChatRow(
    chat: ChatInfo,
    onToggle: (chat: ChatInfo, rowLabel: HTMLElement, checked: boolean) => void,
    initials: (title?: string) => string,
  ): HTMLElement {
    const label = document.createElement('label');
    label.className = 'chat-item' + (chat.on ? '' : ' unselected');
    const dirLbl = document.createElement('span');
    dirLbl.className = 'chat-right-lbl';
    dirLbl.textContent = chat.kind === 'salvas' ? 'E2EE' : (chat.on ? 'Ativo' : 'Pausado');

    const left = document.createElement('div');
    left.className = 'chat-left';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = !!chat.on;
    chk.onchange = (e) => onToggle(chat, label, (e.target as HTMLInputElement).checked);

    const av = document.createElement('div');
    const suffix = chat.kind === 'grupo' ? ' group' : (chat.kind === 'canal' ? ' channel' : '');
    av.className = `chat-avatar${suffix}`;
    if (chat.kind === 'grupo') av.appendChild(Icons.groups());
    if (chat.kind === 'canal') av.appendChild(Icons.lan());
    if (chat.kind !== 'grupo' && chat.kind !== 'canal') av.textContent = initials(chat.title);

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

    left.append(chk, av, info);
    label.append(left, dirLbl);
    return label;
  }
}
