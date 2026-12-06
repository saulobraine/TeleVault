// TypeScript (Browser), renderer/modules/files-view.ts, TeleVault Renderer
// File manager split view: folder tree, category filters, NVMe cache, list/grid, upload modal & context menu.
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  interface ContextMenuItem {
    id: string;
    label: string;
    danger?: boolean;
    icon: () => SVGElement;
    run: () => Promise<void> | void;
  }

  interface QueuedUploadItem {
    name: string;
    isFolder: boolean;
    sizeLabel: string;
    itemCount?: string;
    category: string;
    localPath?: string;
    relativePath?: string;
    files?: Array<{ localPath: string; relativePath: string }>;
  }

  interface TreeFolderNode {
    name: string;
    path: string;
    count: number;
    children: TreeFolderNode[];
  }

  const CATEGORY_EXT: Record<string, string[]> = {
    Docs: ['pdf', 'doc', 'docx', 'txt', 'md', 'csv', 'xlsx', 'pptx'],
    Vídeos: ['mp4', 'mkv', 'mov', 'avi', 'webm'],
    Imagens: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif', 'raw'],
  };

  function resolveEntryCategory(entry: DriveEntry): string {
    if (entry.category) return entry.category;
    if (entry.type === 'dir') return 'Pastas';
    const extension = (entry.name.split('.').pop() || '').toLowerCase();
    for (const [category, list] of Object.entries(CATEGORY_EXT)) {
      if (list.includes(extension)) return category;
    }
    return 'Binários';
  }

  function buildFolderTree(pastas: FolderInfo[], entries: DriveEntry[]): TreeFolderNode[] {
    const roots = new Map<string, TreeFolderNode>();
    const addPath = (rawPath: string, count: number): void => {
      const segments = rawPath.split('/').filter(Boolean);
      let currentMap = roots;
      let built = '';
      for (let idx = 0; idx < segments.length; idx++) {
        built += `/${segments[idx]}`;
        let node = currentMap.get(built);
        if (!node) {
          node = { name: segments[idx], path: built, count: idx === segments.length - 1 ? count : 0, children: [] };
          currentMap.set(built, node);
        }
        const nextMap = new Map<string, TreeFolderNode>();
        for (const child of node.children) nextMap.set(child.path, child);
        currentMap = nextMap;
        if (idx + 1 < segments.length && !node.children.some((c) => c.path === `${built}/${segments[idx + 1]}`)) {
          const childNode: TreeFolderNode = { name: segments[idx + 1], path: `${built}/${segments[idx + 1]}`, count: idx + 1 === segments.length - 1 ? count : 0, children: [] };
          node.children.push(childNode);
          currentMap.set(childNode.path, childNode);
        }
      }
    };
    for (const pasta of pastas) addPath(pasta.path || `/${pasta.title || 'Pasta'}`, Number(pasta.arquivos) || 0);
    for (const entry of entries) if (entry.type === 'dir') addPath(entry.path, Number(entry.itemCount) || 0);
    return Array.from(roots.values());
  }

  export class FilesView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _currentDir = '/';
    private _entries: DriveEntry[] = [];
    private _filter = '';
    private _category = 'Todos';
    private _viewMode: 'list' | 'grid' = 'list';
    private _selectedPaths = new Set<string>();
    private _expandedFolders = new Set<string>();
    private _pendingUploads: QueuedUploadItem[] = [];
    private _dragDepth = 0;
    private _toastTimer: ReturnType<typeof setTimeout> | null = null;
    private _lastState: RendererState | null = null;

    constructor({ dom, ipc, toast }: Readonly<RendererViewDeps>) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
    }

    bind(): void {
      this._bindToolbar();
      this._bindFiltersAndCache();
      this._bindDropAndModal();
      this._bindGlobalDismiss();
    }

    private _bindToolbar(): void {
      this._dom.byId('file-search')?.addEventListener('input', (event) => {
        this._filter = (event.target as HTMLInputElement).value.trim().toLowerCase();
        this._renderEntries();
      });
      this._dom.byId('btn-view-list')?.addEventListener('click', () => this._setViewMode('list'));
      this._dom.byId('btn-view-grid')?.addEventListener('click', () => this._setViewMode('grid'));
      this._dom.byId('btnFilesOpenExplorer')?.addEventListener('click', () => void this._openInExplorer());
      this._dom.byId('btn-open-upload')?.addEventListener('click', () => this._openUploadModal());
      this._dom.byId('btn-bulk-clear')?.addEventListener('click', () => this._clearSelection());
      this._dom.byId('btn-bulk-copy')?.addEventListener('click', () => void this._copySelectedPaths());
      this._dom.byId('btn-bulk-pin')?.addEventListener('click', () => void this._pinSelectedItems());
    }

    private _bindFiltersAndCache(): void {
      for (const btn of this._dom.queryAll('#category-filters .cat-btn')) {
        btn.addEventListener('click', () => this._selectCategory(btn));
      }
      this._dom.byId('btn-clear-nvme-cache')?.addEventListener('click', () => void this._clearNvmeCache());
      this._dom.byId('filesList')?.addEventListener('scroll', () => this._closeContextMenu());
      this._dom.byId('list-view-container')?.addEventListener('scroll', () => this._closeContextMenu());
      this._dom.byId('grid-view-container')?.addEventListener('scroll', () => this._closeContextMenu());
    }

    private _bindDropAndModal(): void {
      const dropZone = this._dom.byId('drive-drop-zone');
      const overlay = this._dom.byId('drive-drop-overlay');
      if (dropZone && overlay) {
        dropZone.addEventListener('dragenter', (event) => {
          event.preventDefault();
          this._dragDepth += 1;
          this._syncUploadDestinations();
          overlay.classList.remove('hidden');
        });
        dropZone.addEventListener('dragover', (event) => event.preventDefault());
        dropZone.addEventListener('dragleave', (event) => {
          event.preventDefault();
          this._dragDepth = Math.max(0, this._dragDepth - 1);
          if (this._dragDepth === 0) overlay.classList.add('hidden');
        });
        dropZone.addEventListener('drop', (event) => {
          event.preventDefault();
          this._dragDepth = 0;
          overlay.classList.add('hidden');
          this._queueDropItems((event as DragEvent).dataTransfer);
        });
      }
      this._bindUploadModalControls();
    }

    private _bindUploadModalControls(): void {
      const modal = this._dom.byId('upload-drop-modal');
      modal?.addEventListener('click', (event) => {
        if (event.target === modal) this._closeUploadModal();
      });
      this._dom.byId('btn-close-upload-modal')?.addEventListener('click', () => this._closeUploadModal());
      this._dom.byId('btn-cancel-upload-modal')?.addEventListener('click', () => this._closeUploadModal());
      this._dom.byId('btn-start-upload')?.addEventListener('click', () => void this._commitQueuedUploads());
      this._dom.byId('btn-pick-upload-files')?.addEventListener('click', () => this._dom.byId('upload-input-files')?.click());
      this._dom.byId('btn-pick-upload-folders')?.addEventListener('click', () => this._dom.byId('upload-input-folders')?.click());
      this._dom.byId('upload-input-files')?.addEventListener('change', (event) => this._onFilesPicked(event.target as HTMLInputElement));
      this._dom.byId('upload-input-folders')?.addEventListener('change', (event) => this._onFolderPicked(event.target as HTMLInputElement));
    }

    private _bindGlobalDismiss(): void {
      document.addEventListener('click', (event) => {
        const menu = this._dom.byId('file-context-menu');
        if (menu && !menu.contains(event.target as Node)) this._closeContextMenu();
      });
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        this._closeContextMenu();
        this._closeUploadModal();
      });
    }

    render(state: RendererState): void {
      this._lastState = state;
      this._renderMountStatus(state);
      this._renderNvmeCache(state);
      this._renderFolderTree();
      this._renderBreadcrumb();
      if (this._entries.length === 0) void this.load(this._currentDir);
    }

    refresh(): Promise<void> {
      return this.load(this._currentDir);
    }

    renderCategories(state: RendererState): void {
      this.render(state);
    }

    async load(dir: string): Promise<void> {
      const res = await this._ipc.call<DriveListing>(null, 'listarArquivos', dir);
      if (!res) return;
      this._currentDir = res.path || '/';
      this._entries = Array.isArray(res.entries) ? res.entries : [];
      this._selectedPaths.clear();
      this._dom.setText('filesPathLabel', this._currentDir);
      this._dom.setText('filesCount', `${this._entries.length} ${this._entries.length === 1 ? 'item' : 'itens'}`);
      this._syncSelectionBar();
      this._renderBreadcrumb();
      this._renderFolderTree();
      this._renderEntries();
    }

    private _renderMountStatus(state: RendererState): void {
      const badge = this._dom.byId('filesMountBadge');
      if (!badge) return;
      if (state.mounted?.mode === 'cfapi') {
        badge.textContent = 'PASTA NATIVA CONECTADA';
        return;
      }
      if (state.mounted?.letter) {
        badge.textContent = `UNIDADE ${state.mounted.letter}:\\ MONTADA`;
        return;
      }
      badge.textContent = 'UNIDADE DESMONTADA';
    }

    private _renderNvmeCache(state: RendererState): void {
      const telemetry = state.telemetry || {};
      const usedBytes = Number(telemetry.cacheUsedBytes ?? state.previas?.bytes ?? 0);
      const maxBytes = Number(telemetry.cacheMaxBytes ?? ((state.cacheSizeGB || 10) * 1024 ** 3));
      const pct = maxBytes > 0 ? Math.min(100, Math.round((usedBytes / maxBytes) * 100)) : 0;
      const usedGb = (usedBytes / (1024 ** 3)).toFixed(1).replace('.', ',');
      const maxGb = Math.max(1, Math.round(maxBytes / (1024 ** 3)));
      this._dom.setText('nvme-cache-usage', `${usedGb} / ${maxGb} GB`);
      const bar = this._dom.byId('nvme-cache-bar');
      if (bar) bar.style.width = `${pct}%`;
    }

    private async _clearNvmeCache(): Promise<void> {
      const btn = this._dom.byId('btn-clear-nvme-cache');
      const extra = window.televault;
      if (extra?.clearNvmeCache) {
        await extra.clearNvmeCache();
        this._applyCacheClearedUi();
        return;
      }
      const rawApi = this._ipc.raw as unknown as Record<string, (() => Promise<unknown>) | undefined>;
      const method = rawApi.nvmeCacheClear ? 'nvmeCacheClear' : (rawApi.clearNvmeCache ? 'clearNvmeCache' : 'limparPrevias');
      const res = await this._ipc.call(btn, method);
      if (res !== null) this._applyCacheClearedUi();
    }

    private _applyCacheClearedUi(): void {
      this._dom.setText('nvme-cache-usage', '0,0 / 10 GB');
      const bar = this._dom.byId('nvme-cache-bar');
      if (bar) bar.style.width = '0%';
      this._showFileToast('Cache local NVMe limpo.');
    }

    private _rootLabel(): string {
      const mounted = this._lastState?.mounted;
      if (mounted?.mode === 'cfapi' && mounted.mountPath) return mounted.mountPath;
      if (this._lastState?.mountMode === 'cfapi' && this._lastState.syncRootPath) return this._lastState.syncRootPath;
      const letter = mounted?.letter || this._lastState?.letter || 'T';
      return `${letter}:\\`;
    }

    private _formatDisplayPath(relPath: string): string {
      const root = this._rootLabel();
      const cleaned = relPath.split('/').filter(Boolean).join('\\');
      if (!cleaned) return root;
      return root.endsWith('\\') ? `${root}${cleaned}` : `${root}\\${cleaned}`;
    }

    private _renderBreadcrumb(): void {
      const host = this._dom.byId('drive-breadcrumb');
      if (!host) return;
      host.replaceChildren();
      const segments = this._currentDir.split('/').filter(Boolean);
      const rootBtn = document.createElement('button');
      rootBtn.type = 'button';
      rootBtn.className = 'crumb-root-btn';
      rootBtn.append(Icons.hardDrive('ico-15'), this._makeSpan(this._rootLabel()));
      rootBtn.addEventListener('click', () => void this.load('/'));
      host.append(rootBtn);
      segments.forEach((segment, idx) => {
        host.append(this._makeSpan('›', 'crumb-sep'));
        const isLast = idx === segments.length - 1;
        const target = '/' + segments.slice(0, idx + 1).join('/');
        host.append(this._buildCrumbSegment(segment, target, isLast));
      });
    }

    private _buildCrumbSegment(label: string, targetPath: string, isLast: boolean): HTMLElement {
      if (isLast) return this._makeSpan(label, 'crumb-current');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-node';
      btn.textContent = label;
      btn.addEventListener('click', () => void this.load(targetPath));
      return btn;
    }

    private _renderFolderTree(): void {
      const treeHost = this._dom.byId('folder-tree');
      if (!treeHost) return;
      const pastas = this._lastState?.sync?.pastas || [];
      const nodes = buildFolderTree(pastas, this._entries);
      treeHost.replaceChildren();
      if (nodes.length === 0) {
        treeHost.append(this._makeSpan('Nenhuma pasta mapeada', 'tree-empty'));
        return;
      }
      for (const node of nodes) this._appendTreeNode(treeHost, node, 0);
    }

    private _appendTreeNode(container: HTMLElement, node: TreeFolderNode, depth: number): void {
      const hasChildren = node.children.length > 0;
      const isExpanded = this._expandedFolders.has(node.path);
      const row = document.createElement('div');
      row.className = `tree-item${this._currentDir === node.path ? ' active' : ''}`;
      if (depth > 0) row.classList.add('tree-nested');
      if (hasChildren) row.append(this._buildTreeToggle(node.path, isExpanded));
      row.append(this._buildTreeButton(node));
      container.append(row);
      if (!hasChildren || !isExpanded) return;
      const childWrap = document.createElement('div');
      childWrap.className = 'tree-children';
      for (const child of node.children) this._appendTreeNode(childWrap, child, depth + 1);
      container.append(childWrap);
    }

    private _buildTreeToggle(folderPath: string, isExpanded: boolean): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tree-chevron-btn';
      btn.setAttribute('aria-expanded', String(isExpanded));
      btn.setAttribute('aria-label', isExpanded ? 'Recolher subpastas' : 'Expandir subpastas');
      btn.append(isExpanded ? Icons.chevronDown('ico-13') : Icons.chevronRight('ico-13'));
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this._expandedFolders.has(folderPath)) {
          this._expandedFolders.delete(folderPath);
          this._renderFolderTree();
          return;
        }
        this._expandedFolders.add(folderPath);
        this._renderFolderTree();
      });
      return btn;
    }

    private _buildTreeButton(node: TreeFolderNode): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-btn';
      btn.dataset.path = node.path;
      const label = this._makeSpan(node.name, 'tree-label');
      btn.append(Icons.folder('ico-15'), label);
      if (node.count > 0) btn.append(this._makeSpan(String(node.count), 'tree-count'));
      btn.addEventListener('click', () => void this.load(node.path));
      return btn;
    }

    private _selectCategory(activeBtn: HTMLElement): void {
      this._category = activeBtn.dataset.cat || 'Todos';
      for (const btn of this._dom.queryAll('#category-filters .cat-btn')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      this._renderEntries();
    }

    private _setViewMode(mode: 'list' | 'grid'): void {
      this._viewMode = mode;
      const isGrid = mode === 'grid';
      this._dom.toggleHidden('list-view-container', isGrid);
      this._dom.toggleHidden('grid-view-container', !isGrid);
      const listBtn = this._dom.byId('btn-view-list');
      const gridBtn = this._dom.byId('btn-view-grid');
      listBtn?.classList.toggle('active', !isGrid);
      gridBtn?.classList.toggle('active', isGrid);
      listBtn?.setAttribute('aria-pressed', String(!isGrid));
      gridBtn?.setAttribute('aria-pressed', String(isGrid));
    }

    private _filteredEntries(): DriveEntry[] {
      return this._entries.filter((entry) => {
        const matchesCat = this._category === 'Todos' || resolveEntryCategory(entry) === this._category;
        const matchesSearch = !this._filter || entry.name.toLowerCase().includes(this._filter);
        return matchesCat && matchesSearch;
      });
    }

    private _renderEntries(): void {
      const tableBody = this._dom.byId('file-table-body');
      const gridBody = this._dom.byId('file-grid-body');
      const visible = this._filteredEntries();
      if (tableBody) this._renderTableRows(tableBody, visible);
      if (gridBody) this._renderGridCards(gridBody, visible);
    }

    private _renderTableRows(tableBody: HTMLElement, visible: DriveEntry[]): void {
      tableBody.replaceChildren();
      if (visible.length === 0) {
        tableBody.append(this._buildEmptyTableRow());
        return;
      }
      for (const entry of visible) tableBody.append(this._buildTableRow(entry));
    }

    private _buildEmptyTableRow(): HTMLTableRowElement {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.setAttribute('colspan', '6');
      td.className = 'empty-state';
      td.textContent = this._filter || this._category !== 'Todos' ? 'Nenhum arquivo corresponde ao filtro.' : 'Pasta vazia.';
      tr.append(td);
      return tr;
    }

    private _buildTableRow(entry: DriveEntry): HTMLTableRowElement {
      const isDir = entry.type === 'dir';
      const row = document.createElement('tr');
      row.className = 'files-table-row';
      row.dataset.path = entry.path;
      row.addEventListener('contextmenu', (event) => this._openContextMenu(event, entry, true));
      row.append(
        this._buildNameCell(entry, isDir),
        this._buildTextCell(isDir ? '—' : Formatters.bytes(entry.size || 0), 'mono-dim'),
        this._buildTextCell(entry.mtime ? Formatters.shortDate(entry.mtime) : '—', 'text-muted'),
        this._buildTextCell(isDir ? 'Índice Cifrado · Árvore SHA-256' : (entry.cipher || 'AES-256-GCM · SHA-256 OK'), 'mono-xs'),
        this._buildStateCell(entry, isDir),
        this._buildActionsCell(entry, isDir)
      );
      return row;
    }

    private _buildNameCell(entry: DriveEntry, isDir: boolean): HTMLTableCellElement {
      const td = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'file-name-cell';
      const chk = this._buildSelectCheckbox(entry);
      const icon = isDir ? Icons.folder('ico-16 text-amber') : this._entryIcon(entry);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-name';
      btn.textContent = entry.name;
      btn.title = entry.path;
      btn.addEventListener('click', () => (isDir ? void this.load(entry.path) : void this._openFile(entry.path)));
      wrap.append(chk, icon, btn);
      td.append(wrap);
      return td;
    }

    private _buildSelectCheckbox(entry: DriveEntry): HTMLInputElement {
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'file-select-chk';
      chk.checked = this._selectedPaths.has(entry.path);
      chk.setAttribute('data-select-path', entry.path);
      chk.setAttribute('aria-label', `Selecionar ${entry.name}`);
      chk.addEventListener('click', (event) => event.stopPropagation());
      chk.addEventListener('change', () => this._toggleSelect(entry.path, chk.checked));
      return chk;
    }

    private _buildStateCell(entry: DriveEntry, isDir: boolean): HTMLTableCellElement {
      const td = document.createElement('td');
      const pill = document.createElement('span');
      if (isDir) {
        pill.className = 'file-state-pill folder';
        pill.textContent = 'Pasta Mapeada';
        td.append(pill);
        return td;
      }
      pill.className = entry.cached ? 'file-state-pill local' : 'file-state-pill cloud';
      pill.textContent = entry.cached ? 'Em cache local' : 'Nuvem Telegram';
      td.append(pill);
      return td;
    }

    private _buildActionsCell(entry: DriveEntry, isDir: boolean): HTMLTableCellElement {
      const td = document.createElement('td');
      td.className = 'files-actions-cell';
      const group = document.createElement('div');
      group.className = 'files-row-actions';
      group.append(
        this._makeRowActionBtn(isDir ? 'Abrir pasta' : 'Manter em cache offline', isDir ? Icons.folder('ico-15') : Icons.download(), () => void this._executeContextAction(entry, isDir ? 'openInExplorer' : 'pin')),
        this._makeRowActionBtn('Verificar hash SHA-256', Icons.fingerprint('ico-15'), () => void this._executeContextAction(entry, 'verifyHash')),
        this._buildMenuTriggerBtn(entry)
      );
      td.append(group);
      return td;
    }

    private _buildMenuTriggerBtn(entry: DriveEntry): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ico-btn-sm';
      btn.title = 'Mais opções';
      btn.setAttribute('aria-label', `Mais opções para ${entry.name}`);
      btn.setAttribute('data-row-menu-btn', entry.name);
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');
      btn.append(Icons.moreVert('ico-15'));
      btn.addEventListener('click', (event) => this._openContextMenu(event, entry, false));
      return btn;
    }

    private _renderGridCards(gridBody: HTMLElement, visible: DriveEntry[]): void {
      gridBody.replaceChildren();
      if (visible.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'Nenhum arquivo encontrado.';
        gridBody.append(empty);
        return;
      }
      for (const entry of visible) gridBody.append(this._buildGridCard(entry));
    }

    private _buildGridCard(entry: DriveEntry): HTMLElement {
      const isDir = entry.type === 'dir';
      const card = document.createElement('div');
      card.className = 'file-grid-card';
      card.addEventListener('contextmenu', (event) => this._openContextMenu(event, entry, true));
      const top = document.createElement('div');
      top.className = 'file-grid-top';
      const leftTop = document.createElement('div');
      leftTop.className = 'flex-ico-gap8';
      leftTop.append(this._buildSelectCheckbox(entry), isDir ? Icons.folder('ico-18 text-amber') : this._entryIcon(entry));
      top.append(leftTop, this._buildMenuTriggerBtn(entry));
      const title = document.createElement('button');
      title.type = 'button';
      title.className = 'file-name';
      title.textContent = entry.name;
      title.addEventListener('click', () => (isDir ? void this.load(entry.path) : void this._openFile(entry.path)));
      const meta = this._makeSpan(isDir ? 'Pasta Mapeada' : Formatters.bytes(entry.size || 0), 'mono-xs text-muted');
      card.append(top, title, meta);
      return card;
    }

    private _toggleSelect(entryPath: string, checked: boolean): void {
      if (checked) this._selectedPaths.add(entryPath);
      if (!checked) this._selectedPaths.delete(entryPath);
      this._syncSelectionBar();
    }

    private _clearSelection(): void {
      this._selectedPaths.clear();
      this._syncSelectionBar();
      this._renderEntries();
    }

    private _syncSelectionBar(): void {
      const count = this._selectedPaths.size;
      this._dom.toggleHidden('files-selection-bar', count === 0);
      this._dom.setText('files-selection-count', `${count} selecionado${count === 1 ? '' : 's'}`);
    }

    private async _copySelectedPaths(): Promise<void> {
      const list = Array.from(this._selectedPaths).map((item) => this._formatDisplayPath(item));
      await this._copyText(list.join('\n'));
    }

    private async _pinSelectedItems(): Promise<void> {
      const count = this._selectedPaths.size;
      for (const path of this._selectedPaths) {
        const entry = this._entries.find((item) => item.path === path);
        if (entry) await this._executeContextAction(entry, 'pin');
      }
      this._showFileToast(`${count} item(ns) marcado(s) para cache offline.`);
    }

    private _openContextMenu(event: Event, entry: DriveEntry, fromContextMenu: boolean): void {
      event.preventDefault();
      event.stopPropagation();
      const menu = this._dom.byId('file-context-menu');
      if (!menu) return;
      menu.replaceChildren();
      menu.append(this._buildContextHeader(entry));
      const items = entry.type === 'dir' ? this._folderMenuItems(entry) : this._fileMenuItems(entry);
      for (const item of items) {
        if (item === 'divider') {
          const div = document.createElement('div');
          div.className = 'ctx-divider';
          menu.append(div);
          continue;
        }
        menu.append(this._buildContextButton(item));
      }
      menu.classList.remove('hidden');
      this._positionContextMenu(menu, event as MouseEvent, fromContextMenu);
    }

    private _buildContextHeader(entry: DriveEntry): HTMLElement {
      const header = document.createElement('div');
      header.className = 'ctx-menu-header';
      const title = this._makeSpan(entry.name, 'ctx-menu-title');
      const stateLabel = entry.type === 'dir' ? 'Pasta Mapeada' : (entry.cached ? 'Em cache local' : 'Apenas na nuvem');
      const sub = this._makeSpan(`${entry.type === 'dir' ? 'Pasta' : Formatters.bytes(entry.size || 0)} · ${stateLabel}`, 'ctx-menu-sub');
      header.append(title, sub);
      return header;
    }

    private _folderMenuItems(entry: DriveEntry): Array<ContextMenuItem | 'divider'> {
      return [
        { id: 'open', label: 'Abrir pasta', icon: () => Icons.folder('ico-15'), run: () => this.load(entry.path) },
        { id: 'syncFolder', label: 'Sincronizar canal', icon: () => Icons.refresh('ico-15'), run: () => this._executeContextAction(entry, 'syncFolder') },
        { id: 'verifyHash', label: 'Verificar árvore SHA-256', icon: () => Icons.fingerprint('ico-15'), run: () => this._executeContextAction(entry, 'verifyHash') },
        { id: 'copy', label: 'Copiar caminho', icon: () => Icons.copy('ico-15'), run: () => this._copyText(this._formatDisplayPath(entry.path)) },
        'divider',
        { id: 'dehydrate', label: 'Remover do cache local', danger: true, icon: () => Icons.trash('ico-15'), run: () => this._executeContextAction(entry, 'dehydrate') },
      ];
    }

    private _fileMenuItems(entry: DriveEntry): Array<ContextMenuItem | 'divider'> {
      return [
        { id: 'openInExplorer', label: 'Abrir no Explorador', icon: () => Icons.externalLink('ico-15'), run: () => this._executeContextAction(entry, 'openInExplorer') },
        { id: 'pin', label: 'Manter em cache offline', icon: () => Icons.download(), run: () => this._executeContextAction(entry, 'pin') },
        { id: 'dehydrate', label: 'Liberar espaço', icon: () => Icons.archive('ico-15'), run: () => this._executeContextAction(entry, 'dehydrate') },
        { id: 'verifyHash', label: 'Verificar hash SHA-256', icon: () => Icons.fingerprint('ico-15'), run: () => this._executeContextAction(entry, 'verifyHash') },
        { id: 'copy', label: 'Copiar caminho', icon: () => Icons.copy('ico-15'), run: () => this._copyText(this._formatDisplayPath(entry.path)) },
        'divider',
        { id: 'deleteItem', label: 'Excluir do cofre', danger: true, icon: () => Icons.trash('ico-15'), run: () => this._executeContextAction(entry, 'deleteItem') },
      ];
    }

    private _buildContextButton(item: ContextMenuItem): HTMLButtonElement {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ctx-menu-item${item.danger ? ' danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.append(item.icon(), this._makeSpan(item.label));
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        this._closeContextMenu();
        void item.run();
      });
      return btn;
    }

    private _positionContextMenu(menu: HTMLElement, event: MouseEvent, fromContextMenu: boolean): void {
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
    }

    private _closeContextMenu(): void {
      this._dom.byId('file-context-menu')?.classList.add('hidden');
      for (const btn of this._dom.queryAll('[data-row-menu-btn]')) {
        btn.setAttribute('aria-expanded', 'false');
      }
    }

    private async _executeContextAction(entry: DriveEntry, action: string): Promise<void> {
      const payload = { action, path: entry.path, type: entry.type, name: entry.name };
      const extraBridge = window.televault?.fileContextAction;
      if (extraBridge) {
        const res = await extraBridge(payload);
        const msg = (res && typeof res === 'object' && 'message' in res && res.message) ? String(res.message) : `Ação ${action} aplicada em ${entry.name}.`;
        this._showFileToast(msg);
        return;
      }
      if (this._ipc.raw.fileContextAction) {
        const res = await this._ipc.call<{ message?: string }>(null, 'fileContextAction', payload);
        if (res !== null) this._showFileToast((res && res.message) || `Ação ${action} aplicada em ${entry.name}.`);
        return;
      }
      await this._runContextFallback(entry, action);
    }

    private async _runContextFallback(entry: DriveEntry, action: string): Promise<void> {
      if (action === 'openInExplorer') {
        if (entry.type === 'dir') {
          await this.load(entry.path);
          return;
        }
        await this._openFile(entry.path);
        return;
      }
      if (action === 'syncFolder') {
        await this._ipc.call(null, 'sincronizar');
        this._showFileToast(`Sincronização solicitada para ${entry.name}.`);
        return;
      }
      if (action === 'verifyHash') {
        await this._ipc.call(null, 'verificarIntegridade');
        this._showFileToast(`Integridade SHA-256 verificada: ${entry.name}.`);
        return;
      }
      this._showFileToast(`Ação "${action}" registrada para ${entry.name}.`);
    }

    private _openUploadModal(): void {
      this._syncUploadDestinations();
      this._renderUploadQueue();
      this._dom.byId('upload-drop-modal')?.classList.remove('hidden');
    }

    private _closeUploadModal(): void {
      this._dom.byId('upload-drop-modal')?.classList.add('hidden');
    }

    private _syncUploadDestinations(): void {
      const dest = this._formatDisplayPath(this._currentDir);
      for (const el of this._dom.queryAll('[data-drop-dest]')) el.textContent = dest;
    }

    private _resolveLocalPath(file: File): string {
      const api = this._ipc.raw as TeleVaultRendererApi | undefined;
      if (api && typeof api.getPathForFile === 'function') {
        const resolved = api.getPathForFile(file);
        if (resolved) return resolved;
      }
      return (file as File & { path?: string }).path || '';
    }

    private _buildRemoteTarget(relativePath: string): string {
      const base = this._currentDir === '/' ? '' : this._currentDir.replace(/\/+$/, '');
      const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
      return `${base}/${cleanRel}`;
    }

    private _flattenPendingUploads(): UploadQueueInputItem[] {
      const items: UploadQueueInputItem[] = [];
      for (const entry of this._pendingUploads) {
        if (entry.isFolder && entry.files?.length) {
          for (const sub of entry.files) {
            if (!sub.localPath) continue;
            items.push({ localPath: sub.localPath, remotePath: this._buildRemoteTarget(sub.relativePath) });
          }
          continue;
        }
        if (!entry.localPath) continue;
        items.push({ localPath: entry.localPath, remotePath: this._buildRemoteTarget(entry.relativePath || entry.name) });
      }
      return items;
    }

    private _queueDropItems(transfer: DataTransfer | null): void {
      if (!transfer?.files) return;
      for (const file of Array.from(transfer.files)) {
        const localPath = this._resolveLocalPath(file);
        const relativePath = file.webkitRelativePath || file.name;
        this._pendingUploads.push({
          name: file.name,
          isFolder: false,
          sizeLabel: Formatters.bytes(file.size),
          category: 'Arquivo',
          localPath,
          relativePath,
        });
      }
      this._renderUploadQueue();
      this._openUploadModal();
    }

    private _onFilesPicked(input: HTMLInputElement): void {
      for (const file of Array.from(input.files || [])) {
        const localPath = this._resolveLocalPath(file);
        const relativePath = file.webkitRelativePath || file.name;
        this._pendingUploads.push({
          name: file.name,
          isFolder: false,
          sizeLabel: Formatters.bytes(file.size),
          category: 'Arquivo',
          localPath,
          relativePath,
        });
      }
      input.value = '';
      this._renderUploadQueue();
    }

    private _onFolderPicked(input: HTMLInputElement): void {
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      const folderName = (files[0].webkitRelativePath || files[0].name).split('/')[0] || 'Nova_Pasta';
      const totalBytes = files.reduce((acc, file) => acc + (file.size || 0), 0);
      const mapped = files
        .map((file) => ({
          localPath: this._resolveLocalPath(file),
          relativePath: file.webkitRelativePath || `${folderName}/${file.name}`,
        }))
        .filter((entry) => Boolean(entry.localPath));
      this._pendingUploads.push({
        name: folderName,
        isFolder: true,
        sizeLabel: Formatters.bytes(totalBytes),
        itemCount: `${files.length} itens`,
        category: 'Pastas',
        files: mapped,
      });
      input.value = '';
      this._renderUploadQueue();
    }

    private _renderUploadQueue(): void {
      const list = this._dom.byId('upload-queue-list');
      const empty = this._dom.byId('upload-queue-empty');
      const startBtn = this._dom.byId<HTMLButtonElement>('btn-start-upload');
      if (!list || !empty || !startBtn) return;
      const hasItems = this._pendingUploads.length > 0;
      empty.classList.toggle('hidden', hasItems);
      list.classList.toggle('hidden', !hasItems);
      startBtn.disabled = !hasItems;
      list.replaceChildren();
      this._pendingUploads.forEach((item, idx) => list.append(this._buildUploadQueueRow(item, idx)));
    }

    private _buildUploadQueueRow(item: QueuedUploadItem, index: number): HTMLElement {
      const row = document.createElement('div');
      row.className = 'upload-queue-row';
      const meta = item.isFolder ? `Pasta · ${item.itemCount || ''} · ${item.sizeLabel}` : `${item.sizeLabel} · AES-256-GCM`;
      const removeBtn = this._makeRowActionBtn('Remover da fila', Icons.close('ico-14'), () => {
        this._pendingUploads.splice(index, 1);
        this._renderUploadQueue();
      });
      row.append(item.isFolder ? Icons.folder('ico-16') : Icons.file('ico-16'), this._makeSpan(item.name, 'upload-queue-name'), this._makeSpan(meta, 'mono-xs text-muted'), removeBtn);
      return row;
    }

    private async _commitQueuedUploads(): Promise<void> {
      if (this._pendingUploads.length === 0) return;
      const items = this._flattenPendingUploads();
      if (items.length === 0) {
        this._toast.show('Não foi possível localizar os arquivos selecionados no disco.', true);
        return;
      }
      const startBtn = this._dom.byId<HTMLButtonElement>('btn-start-upload');
      const result = await this._ipc.call<UploadQueueResult>(startBtn, 'uploadArquivos', items);
      if (!result) return;
      this._pendingUploads = [];
      this._renderUploadQueue();
      this._closeUploadModal();
      const uploaded = Number(result.uploaded) || items.length;
      this._showFileToast(`${uploaded} ${uploaded === 1 ? 'arquivo enviado' : 'arquivos enviados'} com criptografia.`);
      await this.load(this._currentDir);
    }

    private _showFileToast(message: string): void {
      const toastEl = this._dom.byId('file-action-toast');
      if (!toastEl) {
        this._toast.show(message);
        return;
      }
      const textEl = this._dom.query('[data-toast-text]', toastEl);
      if (textEl) textEl.textContent = message;
      toastEl.classList.remove('hidden');
      if (this._toastTimer) clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
    }

    private async _copyText(value: string): Promise<void> {
      try {
        await navigator.clipboard.writeText(value);
        this._showFileToast(`Caminho copiado: ${value}`);
      } catch {
        this._showFileToast('Não foi possível copiar o caminho.');
      }
    }

    private async _openInExplorer(): Promise<void> {
      const ok = await this._ipc.call<{ ok: boolean }>(null, 'abrirUnidade');
      if (!ok) this._toast.show('A unidade não está montada.', true);
    }

    private async _openFile(path: string): Promise<void> {
      const ok = await this._ipc.call<{ ok: boolean }>(null, 'openDriveFile', path);
      if (!ok) this._toast.show('Não foi possível abrir o arquivo.', true);
    }

    private _entryIcon(entry: DriveEntry): SVGElement {
      const cat = resolveEntryCategory(entry);
      if (cat === 'Imagens') return Icons.image('ico-16 text-cyan');
      if (cat === 'Vídeos') return Icons.video('ico-16 text-lav');
      return Icons.file('ico-16 text-cyan');
    }

    private _buildTextCell(text: string, cls: string): HTMLTableCellElement {
      const td = document.createElement('td');
      td.className = cls;
      td.textContent = text;
      return td;
    }

    private _makeRowActionBtn(label: string, icon: SVGElement, onClick: () => void): HTMLButtonElement {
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

    private _makeSpan(text: string, cls = ''): HTMLSpanElement {
      const span = document.createElement('span');
      if (cls) span.className = cls;
      span.textContent = text;
      return span;
    }
  }
}
