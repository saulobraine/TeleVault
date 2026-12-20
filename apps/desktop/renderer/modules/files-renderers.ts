// TypeScript (Browser), renderer/modules/files-renderers.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  export interface FilesRenderCallbacks {
    isSelected: (path: string) => boolean;
    isExpanded: (path: string) => boolean;
    onNavigate: (dir: string) => void;
    onOpenFile: (path: string) => void;
    onToggleSelect: (path: string, checked: boolean) => void;
    onToggleTreeExpand: (path: string) => void;
    onOpenContextMenu: (event: Event, entry: DriveEntry, fromContextMenu: boolean) => void;
    onExecuteAction: (entry: DriveEntry, action: string) => void;
    onThumbnail?: (entry: DriveEntry, target: HTMLElement) => void;
  }

  export function filesMakeSpan(text: string, cls = ''): HTMLSpanElement {
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text;
    return span;
  }

  function makeRowActionBtn(label: string, icon: SVGElement, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ico-btn-sm';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.append(icon);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    return btn;
  }

  function entryIcon(entry: DriveEntry): SVGElement {
    const cat = resolveFileCategory(entry);
    if (cat === 'Imagens') return Icons.image('ico-16 text-cyan');
    if (cat === 'Vídeos') return Icons.video('ico-16 text-lav');
    return Icons.file('ico-16 text-cyan');
  }

  export function renderFileBreadcrumb(host: HTMLElement, rootLabel: string, currentDir: string, onNavigate: (dir: string) => void): void {
    host.replaceChildren();
    const segments = currentDir.split('/').filter(Boolean);
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'crumb-root-btn';
    rootBtn.append(Icons.hardDrive('ico-15'), filesMakeSpan(rootLabel));
    rootBtn.addEventListener('click', () => onNavigate('/'));
    host.append(rootBtn);
    segments.forEach((segment, idx) => {
      host.append(filesMakeSpan('›', 'crumb-sep'));
      const isLast = idx === segments.length - 1;
      const target = '/' + segments.slice(0, idx + 1).join('/');
      if (isLast) {
        host.append(filesMakeSpan(segment, 'crumb-current'));
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-node';
      btn.textContent = segment;
      btn.addEventListener('click', () => onNavigate(target));
      host.append(btn);
    });
  }

  export function renderFileTreeNodes(
    container: HTMLElement,
    nodes: TreeFolderNode[],
    currentDir: string,
    cb: FilesRenderCallbacks,
    depth = 0,
  ): void {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const isExpanded = cb.isExpanded(node.path);
      const row = document.createElement('div');
      row.className = `tree-item${currentDir === node.path ? ' active' : ''}`;
      if (depth > 0) row.classList.add('tree-nested');
      if (hasChildren) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'tree-chevron-btn';
        toggleBtn.dataset.path = node.path;
        toggleBtn.setAttribute('aria-expanded', String(isExpanded));
        toggleBtn.setAttribute('aria-label', isExpanded ? 'Recolher subpastas' : 'Expandir subpastas');
        toggleBtn.append(isExpanded ? Icons.chevronDown('ico-13') : Icons.chevronRight('ico-13'));
        toggleBtn.addEventListener('click', (event) => { event.stopPropagation(); cb.onToggleTreeExpand(node.path); });
        row.append(toggleBtn);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-btn';
      btn.dataset.path = node.path;
      btn.append(Icons.folder('ico-15'), filesMakeSpan(node.name, 'tree-label'));
      const dotClass = resolveSyncTreeDotClass(node.state);
      if (dotClass) btn.append(filesMakeSpan('', dotClass));
      if (node.count > 0) btn.append(filesMakeSpan(String(node.count), 'tree-count'));
      btn.addEventListener('click', () => cb.onNavigate(node.path));
      row.append(btn);
      container.append(row);
      if (hasChildren && isExpanded) {
        const childWrap = document.createElement('div');
        childWrap.className = 'tree-children';
        renderFileTreeNodes(childWrap, node.children, currentDir, cb, depth + 1);
        container.append(childWrap);
      }
    }
  }

  function buildSelectCheckbox(entry: DriveEntry, cb: FilesRenderCallbacks): HTMLInputElement {
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'file-select-chk';
    chk.checked = cb.isSelected(entry.path);
    chk.setAttribute('data-select-path', entry.path);
    chk.setAttribute('aria-label', `Selecionar ${entry.name}`);
    chk.addEventListener('click', (event) => event.stopPropagation());
    chk.addEventListener('change', () => cb.onToggleSelect(entry.path, chk.checked));
    return chk;
  }

  function buildMenuTriggerBtn(entry: DriveEntry, cb: FilesRenderCallbacks): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ico-btn-sm';
    btn.title = 'Mais opções';
    btn.setAttribute('aria-label', `Mais opções para ${entry.name}`);
    btn.setAttribute('data-row-menu-btn', entry.name);
    btn.dataset.path = entry.path;
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.append(Icons.moreVert('ico-15'));
    btn.addEventListener('click', (event) => cb.onOpenContextMenu(event, entry, false));
    return btn;
  }

  function buildTextCell(text: string, cls: string): HTMLTableCellElement {
    const td = document.createElement('td');
    td.className = cls;
    td.textContent = text;
    return td;
  }

  export function renderFileTableRows(tableBody: HTMLElement, visible: DriveEntry[], emptyText: string, cb: FilesRenderCallbacks): void {
    tableBody.replaceChildren();
    if (visible.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.setAttribute('colspan', '6');
      td.className = 'empty-state';
      td.textContent = emptyText;
      tr.append(td);
      tableBody.append(tr);
      return;
    }
    for (const entry of visible) {
      const isDir = entry.type === 'dir';
      const row = document.createElement('tr');
      row.className = 'files-table-row';
      row.dataset.path = entry.path;
      row.addEventListener('contextmenu', (event) => cb.onOpenContextMenu(event, entry, true));

      const nameTd = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'file-name-cell';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-name';
      btn.textContent = entry.name;
      btn.title = entry.path;
      btn.addEventListener('click', () => (isDir ? cb.onNavigate(entry.path) : cb.onOpenFile(entry.path)));
      wrap.append(buildSelectCheckbox(entry, cb), isDir ? Icons.folder('ico-16 text-amber') : entryIcon(entry), btn);
      nameTd.append(wrap);

      const stateTd = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = isDir ? 'file-state-pill folder' : (entry.cached ? 'file-state-pill local' : 'file-state-pill cloud');
      pill.textContent = isDir ? 'Pasta Mapeada' : (entry.cached ? 'Em cache local' : 'Nuvem Telegram');
      stateTd.append(pill);
      const overlay = resolveFileSyncOverlay(entry.state);
      if (overlay) {
        const overlayPill = document.createElement('span');
        overlayPill.className = `${overlay.pillClass} file-sync-overlay`;
        overlayPill.textContent = overlay.label;
        stateTd.append(overlayPill);
      }

      const actTd = document.createElement('td');
      actTd.className = 'files-actions-cell';
      const group = document.createElement('div');
      group.className = 'files-row-actions';
      group.append(
        makeRowActionBtn(isDir ? 'Abrir pasta' : 'Manter em cache offline', isDir ? Icons.folder('ico-15') : Icons.download(), () => cb.onExecuteAction(entry, isDir ? 'openInExplorer' : 'pin')),
        makeRowActionBtn('Verificar hash SHA-256', Icons.fingerprint('ico-15'), () => cb.onExecuteAction(entry, 'verifyHash')),
        buildMenuTriggerBtn(entry, cb),
      );
      actTd.append(group);

      row.append(
        nameTd,
        buildTextCell(isDir ? '—' : Formatters.bytes(entry.size || 0), 'mono-dim'),
        buildTextCell(entry.mtime ? Formatters.shortDate(entry.mtime) : '—', 'text-muted'),
        buildTextCell(isDir ? 'Índice Cifrado · Árvore SHA-256' : (entry.cipher || 'AES-256-GCM · SHA-256 OK'), 'mono-xs'),
        stateTd,
        actTd,
      );
      tableBody.append(row);
    }
  }

  export function renderFileGridCards(gridBody: HTMLElement, visible: DriveEntry[], cb: FilesRenderCallbacks): void {
    gridBody.replaceChildren();
    if (visible.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'Nenhum arquivo encontrado.';
      gridBody.append(empty);
      return;
    }
    for (const entry of visible) {
      const isDir = entry.type === 'dir';
      const card = document.createElement('div');
      card.className = 'file-grid-card';
      card.addEventListener('contextmenu', (event) => cb.onOpenContextMenu(event, entry, true));
      const preview = document.createElement('div');
      preview.className = `file-grid-preview${isDir ? ' is-folder' : ''}`;
      preview.setAttribute('aria-hidden', 'true');
      const fallbackIcon = isDir ? Icons.folder('ico-32 text-amber') : entryIcon(entry);
      preview.append(fallbackIcon);
      if (!isDir) cb.onThumbnail?.(entry, preview);
      const top = document.createElement('div');
      top.className = 'file-grid-top';
      const leftTop = document.createElement('div');
      leftTop.className = 'flex-ico-gap8';
      leftTop.append(buildSelectCheckbox(entry, cb), isDir ? Icons.folder('ico-18 text-amber') : entryIcon(entry));
      top.append(leftTop);
      const gridOverlay = resolveFileSyncOverlay(entry.state);
      if (gridOverlay) {
        const seal = document.createElement('span');
        seal.className = gridOverlay.pillClass;
        seal.textContent = gridOverlay.label;
        top.append(seal);
      }
      top.append(buildMenuTriggerBtn(entry, cb));
      const title = document.createElement('button');
      title.type = 'button';
      title.className = 'file-name';
      title.textContent = entry.name;
      title.addEventListener('click', () => (isDir ? cb.onNavigate(entry.path) : cb.onOpenFile(entry.path)));
      card.append(top, preview, title, filesMakeSpan(isDir ? 'Pasta Mapeada' : Formatters.bytes(entry.size || 0), 'mono-xs text-muted'));
      gridBody.append(card);
    }
  }

  export function buildUploadQueueRowEl(item: QueuedUploadItem, onRemove: () => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'upload-queue-row';
    const meta = item.isFolder ? `Pasta · ${item.itemCount || ''} · ${item.sizeLabel}` : `${item.sizeLabel} · AES-256-GCM`;
    row.append(
      item.isFolder ? Icons.folder('ico-16') : Icons.file('ico-16'),
      filesMakeSpan(item.name, 'upload-queue-name'),
      filesMakeSpan(meta, 'mono-xs text-muted'),
      makeRowActionBtn('Remover da fila', Icons.close('ico-14'), onRemove),
    );
    return row;
  }

  export interface ContextMenuActions {
    state: RendererState | null;
    onNavigate: (dir: string) => void;
    onExecuteAction: (entry: DriveEntry, action: string) => void;
    onCopyText: (value: string) => void;
    onClose: () => void;
  }

  function buildContextMenuItems(entry: DriveEntry, act: ContextMenuActions): Array<ContextMenuItem | 'divider'> {
    if (entry.type === 'dir') {
      return [
        { id: 'open', label: 'Abrir pasta', icon: () => Icons.folder('ico-15'), run: () => act.onNavigate(entry.path) },
        { id: 'pin', label: 'Manter pasta em cache offline', icon: () => Icons.download(), run: () => act.onExecuteAction(entry, 'pin') },
        { id: 'syncFolder', label: 'Sincronizar canal', icon: () => Icons.refresh('ico-15'), run: () => act.onExecuteAction(entry, 'syncFolder') },
        { id: 'verifyHash', label: 'Verificar árvore SHA-256', icon: () => Icons.fingerprint('ico-15'), run: () => act.onExecuteAction(entry, 'verifyHash') },
        { id: 'copy', label: 'Copiar caminho', icon: () => Icons.copy('ico-15'), run: () => act.onCopyText(formatFilesDisplayPath(act.state, entry.path)) },
        'divider',
        { id: 'dehydrate', label: 'Remover do cache local', danger: true, icon: () => Icons.trash('ico-15'), run: () => act.onExecuteAction(entry, 'dehydrate') },
        { id: 'deleteItem', label: 'Excluir pasta do cofre', danger: true, icon: () => Icons.trash('ico-15'), run: () => act.onExecuteAction(entry, 'deleteItem') },
      ];
    }
    return [
      { id: 'openInExplorer', label: 'Abrir no Explorador', icon: () => Icons.externalLink('ico-15'), run: () => act.onExecuteAction(entry, 'openInExplorer') },
      { id: 'pin', label: 'Manter em cache offline', icon: () => Icons.download(), run: () => act.onExecuteAction(entry, 'pin') },
      { id: 'dehydrate', label: 'Liberar espaço', icon: () => Icons.archive('ico-15'), run: () => act.onExecuteAction(entry, 'dehydrate') },
      { id: 'verifyHash', label: 'Verificar hash SHA-256', icon: () => Icons.fingerprint('ico-15'), run: () => act.onExecuteAction(entry, 'verifyHash') },
      { id: 'copy', label: 'Copiar caminho', icon: () => Icons.copy('ico-15'), run: () => act.onCopyText(formatFilesDisplayPath(act.state, entry.path)) },
      'divider',
      { id: 'deleteItem', label: 'Excluir do cofre', danger: true, icon: () => Icons.trash('ico-15'), run: () => act.onExecuteAction(entry, 'deleteItem') },
    ];
  }

  export function populateAndShowContextMenu(
    menu: HTMLElement,
    entry: DriveEntry,
    event: MouseEvent,
    fromContextMenu: boolean,
    act: ContextMenuActions,
  ): void {
    menu.replaceChildren();
    const header = document.createElement('div');
    header.className = 'ctx-menu-header';
    const stateLabel = entry.type === 'dir' ? 'Pasta Mapeada' : (entry.cached ? 'Em cache local' : 'Apenas na nuvem');
    header.append(filesMakeSpan(entry.name, 'ctx-menu-title'), filesMakeSpan(`${entry.type === 'dir' ? 'Pasta' : Formatters.bytes(entry.size || 0)} · ${stateLabel}`, 'ctx-menu-sub'));
    menu.append(header);
    for (const item of buildContextMenuItems(entry, act)) {
      if (item === 'divider') { const div = document.createElement('div'); div.className = 'ctx-divider'; menu.append(div); continue; }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ctx-menu-item${item.danger ? ' danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.append(item.icon(), filesMakeSpan(item.label));
      btn.addEventListener('click', (ev) => { ev.stopPropagation(); act.onClose(); void item.run(); });
      menu.append(btn);
    }
    menu.classList.remove('hidden');
    const trigger = event.currentTarget as HTMLElement | null;
    let left = Number(event.clientX) || 120;
    let top = Number(event.clientY) || 120;
    if (!fromContextMenu && trigger && typeof trigger.getBoundingClientRect === 'function') {
      const rect = trigger.getBoundingClientRect();
      left = Math.max(12, rect.right - 240);
      top = rect.bottom + 6;
      trigger.setAttribute('aria-expanded', 'true');
    }
    menu.style.left = `${Math.min(Math.max(12, left), Math.max(12, (window.innerWidth || 1280) - 256))}px`;
    menu.style.top = `${Math.min(Math.max(48, top), Math.max(48, (window.innerHeight || 800) - 280))}px`;
    menu.querySelector<HTMLButtonElement>('button')?.focus();
  }

  export function renderNvmeCacheState(dom: DomHelper, state: RendererState): void {
    const telemetry = state.telemetry || {};
    const usedBytes = Number(telemetry.cacheUsedBytes ?? state.previas?.bytes ?? 0);
    const maxBytes = Number(telemetry.cacheMaxBytes ?? ((state.cacheSizeGB || 10) * 1024 ** 3));
    const pct = maxBytes > 0 ? Math.min(100, Math.round((usedBytes / maxBytes) * 100)) : 0;
    const usedGb = (usedBytes / (1024 ** 3)).toFixed(1).replace('.', ',');
    const maxGb = Math.max(1, Math.round(maxBytes / (1024 ** 3)));
    dom.setText('nvme-cache-usage', `${usedGb} / ${maxGb} GB`);
    const bar = dom.byId('nvme-cache-bar');
    if (bar) bar.style.width = `${pct}%`;
  }

  export function renderMountStatusBadge(dom: DomHelper, state: RendererState): void {
    const badge = dom.byId('filesMountBadge');
    if (!badge) return;
    if (state.mounted?.mode === 'cfapi') { badge.textContent = 'PASTA NATIVA CONECTADA'; return; }
    if (state.mounted?.letter) { badge.textContent = `UNIDADE ${state.mounted.letter}:\\ MONTADA`; return; }
    badge.textContent = 'UNIDADE DESMONTADA';
  }
}
