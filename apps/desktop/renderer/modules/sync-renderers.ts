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
    const paragraph = document.createElement('p');
    paragraph.className = 'empty-state';
    paragraph.textContent = text;
    return paragraph;
  }

  export function buildPendingRow(item: PendingFileItem, rateBps = 0): HTMLElement {
    const row = document.createElement('div');
    row.className = 'pending-row';

    const left = document.createElement('div');
    left.className = 'pending-left';
    const iconBox = document.createElement('div');
    iconBox.className = 'pending-ico';
    iconBox.appendChild(resolveCategoryIcon(item.category));
    const info = document.createElement('div');
    info.className = 'pending-info';
    const name = document.createElement('span');
    name.className = 'pending-name';
    name.textContent = item.name || item.title || `msg_${item.msgId || item.id}`;
    const source = document.createElement('span');
    source.className = 'pending-source';
    source.textContent = `${item.conversa || item.title || 'Conversa'} · ${item.category || 'Outros'}`;
    info.append(name, source);
    left.append(iconBox, info);

    const right = document.createElement('div');
    right.className = 'pending-right';
    const size = document.createElement('span');
    size.className = 'pending-size';
    size.textContent = Formatters.bytes(item.size || 0);
    right.append(size);
    if (rateBps > 0) {
      const etaLabel = document.createElement('span');
      etaLabel.className = 'pending-eta';
      etaLabel.textContent = `~${Formatters.eta((item.size || 0) / rateBps)}`;
      right.append(etaLabel);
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
    onReactivate: (button: HTMLElement, key: string) => void,
    onDetails: (folder: FolderInfo) => void,
    sync?: SyncState | null,
    onRetryOrReview?: (folder: FolderInfo) => void,
    onErrorDetails?: (folder: FolderInfo) => void,
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'folder-card';

    const left = document.createElement('div');
    left.className = 'folder-card-left';
    const iconBox = document.createElement('div');
    iconBox.className = 'folder-ico';
    iconBox.appendChild(Icons.shieldLock());
    const info = document.createElement('div');
    info.className = 'folder-info';
    const title = document.createElement('b');
    title.textContent = folder.path.slice(1) + (folder.title && folder.title !== folder.path.slice(1) ? ` (${folder.title})` : '');
    const idLabel = document.createElement('small');
    idLabel.textContent = `ID: ${folder.chave || folder.channelId || 'canal'} · Canal E2EE`;
    const countLabel = document.createElement('small');
    countLabel.className = 'folder-cnt';
    const size = typeof folder.bytes === 'number' && folder.bytes > 0 ? ` (${Formatters.bytes(folder.bytes)})` : '';
    countLabel.textContent = `${folder.arquivos || 0} arquivo(s)${size}`;
    info.append(title, idLabel, countLabel);
    left.append(iconBox, info);

    const folderError = folder.chave ? sync?.errosPorPasta?.[folder.chave] : undefined;
    const blocked = folderError?.kind === 'conflict';
    const hasError = Boolean(folderError);
    const pill = document.createElement('span');
    pill.className = folder.apagado || hasError ? 'badge-err-sm' : 'badge-green-sm';
    if (!folder.apagado && !folder.off && !hasError) {
      const dot = document.createElement('span');
      dot.className = 'dot-green-sm';
      pill.appendChild(dot);
    }
    const statusText = document.createElement('span');
    statusText.textContent = blocked ? 'Bloqueado' : hasError ? 'Erro' : folder.apagado ? 'Canal apagado' : (folder.off ? 'Fora da unidade' : 'Sincronizado');
    pill.appendChild(statusText);
    if (hasError && folderError?.message) {
      const errorLabel = document.createElement('small');
      errorLabel.className = 'folder-cnt';
      errorLabel.textContent = folderError.message;
      info.appendChild(errorLabel);
    }

    const actions = document.createElement('div');
    actions.className = 'folder-actions';
    if (onRetryOrReview && (blocked || folderError?.retryable)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sec';
      button.textContent = blocked ? 'Revisar' : 'Tentar de novo';
      button.onclick = () => onRetryOrReview(folder);
      actions.appendChild(button);
    }
    if (hasError && onErrorDetails) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sec';
      button.textContent = 'Ver detalhes';
      button.onclick = () => onErrorDetails(folder);
      actions.appendChild(button);
    }
    if (folder.off && !folder.apagado) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sec';
      button.textContent = 'Trazer de volta';
      button.onclick = () => onReactivate(button, folder.chave);
      actions.appendChild(button);
    }
    if (!folder.off || folder.apagado) {
      actions.append(
        buildSmallIconBtn('Abrir pasta no Windows', Icons.folder('ico-15'), onOpenDrive),
        buildSmallIconBtn('Detalhes do canal', Icons.moreVert('ico-15'), () => onDetails(folder)),
      );
    }

    const right = document.createElement('div');
    right.className = 'folder-card-right';
    right.append(pill, actions);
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
    const directionLabel = document.createElement('span');
    directionLabel.className = 'chat-right-lbl';
    directionLabel.textContent = chat.kind === 'salvas' ? 'E2EE' : (chat.on ? 'Ativo' : 'Pausado');

    const left = document.createElement('div');
    left.className = 'chat-left';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !!chat.on;
    checkbox.onchange = (event) => onToggle(chat, label, (event.target as HTMLInputElement).checked);

    const avatar = document.createElement('div');
    const suffix = chat.kind === 'grupo' ? ' group' : (chat.kind === 'canal' ? ' channel' : '');
    avatar.className = `chat-avatar${suffix}`;
    if (chat.kind === 'grupo') avatar.appendChild(Icons.groups());
    if (chat.kind === 'canal') avatar.appendChild(Icons.lan());
    if (chat.kind !== 'grupo' && chat.kind !== 'canal') avatar.textContent = initials(chat.title);

    const info = document.createElement('div');
    info.className = 'chat-info';
    const topRow = document.createElement('div');
    topRow.className = 'chat-top-row';
    const titleElement = document.createElement('span');
    titleElement.className = 't';
    titleElement.textContent = chat.title;
    const badge = document.createElement('span');
    badge.className = 'chat-badge' + (chat.kind === 'salvas' ? ' prio' : '');
    badge.textContent = chat.kind === 'salvas' ? 'Prioritário' : (KIND_LABELS[chat.kind] || 'Chat');
    topRow.append(titleElement, badge);
    const subtitle = document.createElement('span');
    subtitle.className = 'chat-sub';
    const parts = [KIND_LABELS[chat.kind] || 'Chat', chat.kind !== 'salvas' && chat.criador ? 'seu' : '', chat.jaSincronizada ? 'sincronizada' : 'pronta para sync'].filter(Boolean);
    subtitle.textContent = parts.join(' · ');
    info.append(topRow, subtitle);

    left.append(checkbox, avatar, info);
    label.append(left, directionLabel);
    return label;
  }
}
