// TypeScript (Browser), renderer/modules/files-view.ts, TeleVault Renderer
// File manager split view: folder tree, category filters, NVMe cache, list/grid, upload modal & context menu.
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  export class ThumbnailResultCache {
    private readonly _limit: number;
    private readonly _entries = new Map<string, string | null>();

    constructor(limit = 128) { this._limit = Math.max(1, Math.floor(limit)); }

    has(key: string): boolean { return this._entries.has(key); }

    get(key: string): string | null | undefined {
      if (!this._entries.has(key)) return undefined;
      const value = this._entries.get(key)!;
      this._entries.delete(key);
      this._entries.set(key, value);
      return value;
    }

    set(key: string, value: string | null): void {
      this._entries.delete(key);
      this._entries.set(key, value);
      while (this._entries.size > this._limit) this._entries.delete(this._entries.keys().next().value!);
    }

    get size(): number { return this._entries.size; }
  }

  export class FilesView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _currentDir = '/';
    private _entries: DriveEntry[] = [];
    private _listingError: string | null = null;
    private _listingErrorDir = '/';
    private _loadGeneration = 0;
    private _filter = '';
    private _category = 'Todos';
    private _viewMode: 'list' | 'grid' = 'list';
    private _sortKey: DriveEntrySortKey = 'name';
    private _sortDirection: DriveSortDirection = 'asc';
    private _wizardPickedFiles: File[] = [];
    private readonly _viewModeStorageKey = 'televault.files.viewMode';
    private _selectedPaths = new Set<string>();
    private _expandedFolders = new Set<string>();
    private _pendingUploads: QueuedUploadItem[] = [];
    private _dragDepth = 0;
    private _toastTimer: ReturnType<typeof setTimeout> | null = null;
    private _lastState: RendererState | null = null;
    private _thumbnailRequests = new Map<string, { id: string; target: HTMLElement }>();
    private _thumbnailActiveCount = 0;
    private _thumbnailQueue: Array<{ key: string; entry: DriveEntry; request: { id: string; target: HTMLElement } }> = [];
    private readonly _maxConcurrentThumbnails = 8;
    private _thumbnailCache = new ThumbnailResultCache(128);
    private _contextActionsInFlight = new Set<string>();
    private _contextMenuTrigger: HTMLElement | null = null;
    private _driveSyncOpenerFocusKey: string | null = null;
    private _lastPaneFocusKey: string | null = null;
    private _folderPaneWasHidden = false;
    private _collapsedTreeChild: { parentPath: string; childKey: string } | null = null;
    private _pendingTreeAnnouncement: string | null = null;
    private _treeAnnouncementQueued = false;
    private _treeAnnouncementGeneration = 0;
    private _treePaneSectionHidden: boolean | null = null;
    private _folderForestCache: { pastas: FolderInfo[]; entries: DriveEntry[]; forest: TreeFolderNode[] } | null = null;
    private _prevFolderErrorMessages = new Map<string, string>();
    private _folderErrorSnapshotSeen = false;
    private _emptyPastas: FolderInfo[] = [];
    private _thumbnailSequence = 0;
    private _driveSyncScope: DriveSyncScope | null = null;
    private _driveSyncPreview: DriveSyncPreview | null = null;
    private _driveSyncJobId: string | null = null;
    private _driveSyncPollTimer: ReturnType<typeof setInterval> | null = null;
    private _driveSyncPollInFlight = false;
    private _driveSyncJobActive = false;
    private _driveSyncFolderErrors = new Map<string, number>();
    private _driveSyncExcludedPaths = new Set<string>();
    private _driveSyncSelectiveFolderPaths = new Map<string, string[]>();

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
      this._setViewMode(this._readPersistedViewMode());
      this._dom.byId('folder-tree')?.addEventListener('focusin', (event) => {
        this._lastPaneFocusKey = this._focusKeyOf(event.target as HTMLElement);
      });
      this._bindTreeAnnouncementVisibilityGuard();
      this._dom.byId('file-search')?.addEventListener('input', (event) => {
        this._filter = (event.target as HTMLInputElement).value.trim().toLowerCase();
        this._renderEntries();
      });
      this._dom.byId('btn-view-list')?.addEventListener('click', () => this._setViewMode('list'));
      this._dom.byId('btn-view-grid')?.addEventListener('click', () => this._setViewMode('grid'));
      this._dom.byId('btnFilesOpenExplorer')?.addEventListener('click', () => void this._openInExplorer());
      this._dom.byId('btn-close-folder-wizard')?.addEventListener('click', () => this._closeFolderWizard());
      this._dom.byId('btn-wizard-cancel')?.addEventListener('click', () => this._closeFolderWizard());
      this._dom.byId('btn-wizard-confirm')?.addEventListener('click', () => void this._confirmFolderWizard());
      this._dom.byId('btn-wizard-pick-local')?.addEventListener('click', () => this._dom.byId('wizard-folder-picker')?.click());
      this._dom.byId('btn-wizard-create-subfolder')?.addEventListener('click', () => { this._closeFolderWizard(); this._toggleCreateFolderRow(true); });
      this._dom.byId<HTMLInputElement>('inp-wizard-local-path')?.addEventListener('input', () => this._refreshFolderWizard());
      this._dom.byId<HTMLInputElement>('inp-wizard-channel-name')?.addEventListener('input', () => this._refreshFolderWizard());
      this._dom.byId<HTMLSelectElement>('sel-wizard-channel-existing')?.addEventListener('change', () => this._refreshFolderWizard());
      this._dom.byId<HTMLInputElement>('wizard-folder-picker')?.addEventListener('change', (event) => this._onWizardFolderPicked(event.target as HTMLInputElement));
      for (const radioId of ['wizard-channel-new-radio', 'wizard-channel-existing-radio', 'wizard-mode-placeholders-radio', 'wizard-mode-materialize-radio']) {
        this._dom.byId<HTMLInputElement>(radioId)?.addEventListener('change', () => this._refreshFolderWizard());
      }
      for (const btn of this._dom.queryAll('[data-sort-key]')) {
        btn.addEventListener('click', () => this._toggleSort(btn.dataset.sortKey as DriveEntrySortKey));
      }
      this._dom.byId('btn-create-folder')?.addEventListener('click', () => this._openFolderWizard());
      this._dom.byId('btn-confirm-create-folder')?.addEventListener('click', () => void this._createFolderFromPane());
      this._dom.byId('btn-cancel-create-folder')?.addEventListener('click', () => this._toggleCreateFolderRow(false));
      this._dom.byId<HTMLInputElement>('inp-new-folder')?.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key === 'Enter') void this._createFolderFromPane();
      });
      this._dom.byId('btnForceLocalCloudSync')?.addEventListener('click', () => void this._forceLocalCloudSync());
      this._dom.byId('btn-open-drive-sync-all')?.addEventListener('click', () => this._openDriveSyncDialog({ kind: 'all' }));
      this._dom.byId('btn-open-drive-sync-selected')?.addEventListener('click', () => this._openDriveSyncDialog({ kind: 'selected', paths: [...this._selectedPaths] }));
      this._dom.byId('btn-close-drive-sync')?.addEventListener('click', () => this._closeDriveSyncDialog());
      this._dom.byId('btn-preview-drive-sync')?.addEventListener('click', () => void this._previewDriveSync());
      this._dom.byId('btn-start-drive-sync')?.addEventListener('click', () => void this._startDriveSyncJob());
      this._dom.byId('btn-cancel-drive-sync')?.addEventListener('click', () => void this._cancelDriveSyncJob());
      this._dom.byId('drive-sync-direction-options')?.addEventListener('change', () => this._onDriveSyncOptionsChanged());
      this._dom.byId('drive-sync-hydrate')?.addEventListener('change', () => this._onDriveSyncOptionsChanged());
      this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.addEventListener('close', () => this._restoreDriveSyncOpenerFocus());
      this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.addEventListener('cancel', (event) => {
        if (this._driveSyncJobActive) {
          event.preventDefault();
          this._blockDriveSyncCloseWithFeedback();
        }
      });
      this._dom.byId('btn-open-upload')?.addEventListener('click', () => this._openUploadModal());
      this._dom.byId('btn-bulk-clear')?.addEventListener('click', () => this._clearSelection());
      this._dom.byId('btn-bulk-copy')?.addEventListener('click', () => void this._copySelectedPaths());
      this._dom.byId('btn-bulk-pin')?.addEventListener('click', () => void this._pinSelectedItems());
    }

    private _bindFiltersAndCache(): void {
      for (const button of this._dom.queryAll('#category-filters .cat-btn')) {
        button.addEventListener('click', () => this._selectCategory(button));
      }
      this._dom.byId('btn-clear-nvme-cache')?.addEventListener('click', () => void this._clearNvmeCache());
      this._dom.byId('filesList')?.addEventListener('scroll', () => this._closeContextMenu());
      this._dom.byId('list-view-container')?.addEventListener('scroll', () => this._closeContextMenu());
      this._dom.byId('grid-view-container')?.addEventListener('scroll', () => this._closeContextMenu());
      this._dom.byId('folder-tree')?.addEventListener('keydown', (event) => this._onFolderTreeKeyDown(event as KeyboardEvent));
      this._dom.byId('file-context-menu')?.addEventListener('keydown', (event) => this._onContextMenuKeyDown(event as KeyboardEvent));
    }

    private _onFolderTreeKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const host = this._dom.byId('folder-tree');
      const buttons = host ? [...host.querySelectorAll<HTMLButtonElement>('.tree-chevron-btn, .folder-btn, .sf-name-btn')] : [];
      const current = document.activeElement as HTMLButtonElement | null;
      const index = current ? buttons.indexOf(current) : -1;
      if (index === -1 || !host) return;
      event.preventDefault();
      if (event.key === 'ArrowDown') { if (index < buttons.length - 1) buttons[index + 1].focus(); return; }
      if (event.key === 'ArrowUp') { if (index > 0) buttons[index - 1].focus(); return; }
      const chevron = this._treeChevronFor(buttons, buttons[index]);
      if (event.key === 'ArrowRight' && chevron?.getAttribute('aria-expanded') === 'false') this._expandTreeRowAndRefocusChild(host, chevron);
      if (event.key === 'ArrowLeft') this._collapseTreeRowFromKeyboard(host, buttons, index, chevron);
    }

    private _collapseTreeRowFromKeyboard(host: HTMLElement, buttons: HTMLButtonElement[], index: number, chevron: HTMLButtonElement | null): void {
      if (chevron?.getAttribute('aria-expanded') === 'true') { chevron.click(); return; }
      const current = buttons[index];
      const parentPath = this._parentTreePath(current.dataset?.path || '');
      const parentChevron = parentPath ? buttons.find((button) => button.classList.contains('tree-chevron-btn') && button.dataset?.path === parentPath) : null;
      const parentButton = parentPath ? buttons.find((button) => button.classList.contains('folder-btn') && button.dataset?.path === parentPath) : null;
      if (!parentChevron || !parentButton) {
        if (index > 0) buttons[index - 1].focus();
        return;
      }
      this._collapsedTreeChild = { parentPath, childKey: this._focusKeyOf(current) };
      parentChevron.click();
      const refreshedParent = [...host.querySelectorAll<HTMLButtonElement>('.folder-btn')].find((button) => button.dataset?.path === parentPath);
      refreshedParent?.focus();
    }

    private _expandTreeRowAndRefocusChild(host: HTMLElement, chevron: HTMLButtonElement): void {
      const parentPath = chevron.dataset?.path || '';
      const remembered = this._collapsedTreeChild?.parentPath === parentPath ? this._collapsedTreeChild : null;
      chevron.click();
      if (!remembered) return;
      this._collapsedTreeChild = null;
      const child = [...host.querySelectorAll<HTMLButtonElement>('.folder-btn')].find((button) => this._focusKeyOf(button) === remembered.childKey);
      child?.focus();
    }

    private _parentTreePath(rowPath: string): string {
      const slashIndex = rowPath.lastIndexOf('/');
      return slashIndex > 0 ? rowPath.slice(0, slashIndex) : '';
    }

    private _treeChevronFor(buttons: HTMLButtonElement[], button: HTMLButtonElement): HTMLButtonElement | null {
      if (button.classList.contains('tree-chevron-btn')) return button;
      const rowPath = button.dataset?.path;
      if (!rowPath) return null;
      return buttons.find((candidate) => candidate.classList.contains('tree-chevron-btn') && candidate.dataset?.path === rowPath) || null;
    }

    private _onContextMenuKeyDown(event: KeyboardEvent): void {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const menu = this._dom.byId('file-context-menu');
      if (!menu) return;
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button')];
      if (!items.length) return;
      const current = document.activeElement as HTMLButtonElement | null;
      const index = current ? items.indexOf(current) : -1;
      event.preventDefault();
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % items.length
            : (index - 1 + items.length) % items.length;
      items[next].focus();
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
      modal?.addEventListener('click', (event) => { if (event.target === modal) this._closeUploadModal(); });
      modal?.addEventListener('keydown', (event) => this._onUploadModalKeyDown(event as KeyboardEvent));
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
      this._renderDriveSyncAvailability(state);
      this._renderNvmeCache(state);
      this._renderFolderTree();
      this._renderBreadcrumb();
      if (this._entries.length === 0) void this.load(this._currentDir);
    }

    refresh(): Promise<void> { return this.load(this._currentDir); }

    openDriveSyncForPaths(paths: string[]): void {
      const selected = paths.filter((itemPath) => typeof itemPath === 'string' && itemPath.trim()).map((itemPath) => itemPath.trim());
      if (!selected.length) return;
      this._openDriveSyncDialog({ kind: 'selected', paths: selected });
      void this._previewDriveSync();
    }

    async navigateToPath(rawPath: string): Promise<void> {
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\\0') || rawPath.includes(':') || rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
        this._showFileToast('O caminho recebido pelo menu do Windows é inválido.');
        return;
      }
      const segments = rawPath.replace(/\\\\/g, '/').split('/').filter(Boolean);
      if (!segments.length || segments.some((segment) => segment === '.' || segment === '..')) {
        this._showFileToast('O caminho recebido pelo menu do Windows é inválido.');
        return;
      }
      const targetPath = `/${segments.join('/')}`;
      const parentPath = targetPath.slice(0, targetPath.lastIndexOf('/')) || '/';
      try {
        await this.load(parentPath);
      } catch {
        this._showFileToast('Nao foi possivel atualizar a pasta de destino.');
        return;
      }
      if (this._listingError) return;
      const target = this._entries.find((entry) => entry.path.replace(/\\\\/g, '/') === targetPath);
      if (!target) {
        this._showFileToast('O item não foi encontrado na listagem atualizada do TeleVault.');
        return;
      }
      let ancestorPath = '';
      for (const segment of segments.slice(0, -1)) {
        ancestorPath += `/${segment}`;
        this._expandedFolders.add(ancestorPath);
      }
      if (target.type === 'dir') this._expandedFolders.add(targetPath);
      this._renderFolderTree();
      this._selectedPaths.clear();
      this._selectedPaths.add(target.path);
      this._syncSelectionBar();
      this._renderEntries();
      const row = this._dom.query(`[data-path="${CSS.escape(target.path)}"]`);
      row?.scrollIntoView?.({ block: 'nearest' });
      const focusTarget = row?.querySelector<HTMLElement>('button, input, [tabindex]') || row;
      focusTarget?.focus?.();
    }

    renderCategories(state: RendererState): void { this.render(state); }

    async load(dir: string): Promise<void> {
      const loadGeneration = (this._loadGeneration || 0) + 1;
      this._loadGeneration = loadGeneration;
      this._cancelThumbnailRequests();
      const res = await this._ipc.call<DriveListing>(null, 'listarArquivos', dir);
      if (loadGeneration !== this._loadGeneration) return;
      if (!res) {
        this._listingError = 'Não foi possível listar os arquivos.';
        this._listingErrorDir = dir;
        this._renderEntries();
        this._renderFolderTree();
        return;
      }
      this._listingError = null;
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

    private _renderCallbacks(): FilesRenderCallbacks {
      return {
        isSelected: (path) => this._selectedPaths.has(path),
        isExpanded: (path) => this._expandedFolders.has(path),
        onNavigate: (dir) => void this.load(dir),
        onOpenFile: (p) => void this._openFile(p),
        onToggleSelect: (p, checked) => this._toggleSelect(p, checked),
        onToggleTreeExpand: (p) => {
          const wasExpanded = this._expandedFolders.has(p);
          if (wasExpanded) this._expandedFolders.delete(p);
          if (!wasExpanded) this._expandedFolders.add(p);
          this._announceFolderTreeState(p, !wasExpanded);
          this._renderFolderTree();
        },
        onOpenContextMenu: (event, entry, fromContextMenu) => this._openContextMenu(event, entry, fromContextMenu),
        onExecuteAction: (entry, action) => void this._executeContextAction(entry, action),
        onThumbnail: (entry, target) => this._loadThumbnail(entry, target),
      };
    }

    private _renderMountStatus(state: RendererState): void { renderMountStatusBadge(this._dom, state); }

    private _supportsDriveSync(state: RendererState | null = this._lastState): boolean {
      return state?.mounted?.mode === 'cfapi';
    }

    private _renderDriveSyncAvailability(state: RendererState): void {
      const supported = this._supportsDriveSync(state);
      this._dom.toggleHidden('btnForceLocalCloudSync', !supported);
      this._dom.toggleHidden('btn-open-drive-sync-all', !supported);
      this._dom.toggleHidden('btn-open-drive-sync-selected', !supported || this._selectedPaths.size === 0);
      if (!supported && this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.open && !this._driveSyncJobActive) {
        this._closeDriveSyncDialog();
      }
    }

    private _driveSyncErrorMessage(error: unknown, fallback: string): string {
      const detail = typeof error === 'string'
        ? error.trim()
        : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
          ? error.message.trim()
          : '';
      return detail ? `${fallback} ${detail}` : fallback;
    }

    private _renderNvmeCache(state: RendererState): void { renderNvmeCacheState(this._dom, state); }

    private _openDriveSyncDialog(scope: DriveSyncScope): void {
      if (this._lastState && !this._supportsDriveSync()) {
        this._showFileToast('A sincronização bidirecional exige a unidade montada no modo nativo Cloud Files (CfAPI).');
        return;
      }
      if (this._driveSyncJobActive) {
        this._showFileToast('Já há uma sincronização em andamento.');
        return;
      }
      if (scope.kind === 'selected' && scope.paths.length === 0) {
        this._showFileToast('Selecione ao menos um item.');
        return;
      }
      this._driveSyncScope = scope.kind === 'all' ? { kind: 'all' } : { kind: 'selected', paths: [...scope.paths] };
      this._driveSyncPreview = null;
      this._driveSyncExcludedSet().clear();
      const count = scope.kind === 'selected' ? scope.paths.length : null;
      this._dom.setText('drive-sync-scope-label', scope.kind === 'all' ? 'Escopo: tudo' : `Escopo: ${count} selecionado${count === 1 ? '' : 's'}`);
      const localToCloud = this._dom.query('input[name="drive-sync-direction"][value="local-to-cloud"]', this._dom.byId('drive-sync-direction-options') || document) as HTMLInputElement | null;
      if (localToCloud) localToCloud.checked = true;
      const hydrate = this._dom.byId<HTMLInputElement>('drive-sync-hydrate');
      if (hydrate) hydrate.checked = false;
      this._dom.toggleHidden('drive-sync-preview', true);
      this._dom.toggleHidden('drive-sync-job', true);
      this._dom.setText('drive-sync-preview-message', '');
      this._updateDriveSyncHydrateVisibility();
      const paneHost = this._dom.byId('folder-tree');
      const activeBeforeOpen = document.activeElement as HTMLElement | null;
      this._driveSyncOpenerFocusKey = activeBeforeOpen && paneHost?.contains(activeBeforeOpen) ? this._focusKeyOf(activeBeforeOpen) : null;
      const dialog = this._dom.byId<HTMLDialogElement>('drive-sync-dialog');
      if (dialog && !dialog.open) dialog.showModal();
    }

    private _closeDriveSyncDialog(): void {
      if (this._driveSyncJobActive) {
        this._blockDriveSyncCloseWithFeedback();
        return;
      }
      this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.close();
      this._restoreDriveSyncOpenerFocus();
    }

    private _restoreDriveSyncOpenerFocus(): void {
      const key = this._driveSyncOpenerFocusKey;
      this._driveSyncOpenerFocusKey = null;
      if (!key) return;
      const host = this._dom.byId('folder-tree');
      if (!host) return;
      const dialog = this._dom.byId('drive-sync-dialog');
      const active = document.activeElement as HTMLElement | null;
      const focusLeftPane = !active || active === document.body || !active.isConnected;
      const focusInsideDialog = !!active && !!dialog?.contains(active);
      if (!focusLeftPane && !focusInsideDialog) return;
      const replacement = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => this._focusKeyOf(button) === key);
      replacement?.focus();
    }

    private _driveSyncExcludedSet(): Set<string> {
      this._driveSyncExcludedPaths ??= new Set<string>();
      return this._driveSyncExcludedPaths;
    }

    private _setDriveSyncCloseLocked(locked: boolean): void {
      const button = this._dom.byId<HTMLButtonElement>('btn-close-drive-sync');
      if (!button) return;
      button.disabled = locked;
      if (locked) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      button.title = locked ? 'Sincronização em andamento — cancele o job para fechar' : 'Fechar';
    }

    private _blockDriveSyncCloseWithFeedback(): void {
      if (!this._driveSyncJobActive) return;
      this._dom.setText('drive-sync-job-status', 'Sincronização em andamento: use Cancelar para interromper antes de fechar.');
    }

    private _onDriveSyncOptionsChanged(): void {
      this._driveSyncPreview = null;
      this._driveSyncExcludedSet().clear();
      this._dom.byId<HTMLButtonElement>('btn-start-drive-sync')?.setAttribute('disabled', '');
      this._dom.toggleHidden('drive-sync-preview', true);
      this._updateDriveSyncHydrateVisibility();
    }

    private _updateDriveSyncHydrateVisibility(): void {
      const direction = this._driveSyncDirection();
      this._dom.toggleHidden('drive-sync-hydrate-wrap', direction !== 'cloud-to-local');
    }

    private _setDriveSyncOptionsDisabled(disabled: boolean): void {
      for (const input of this._dom.queryAll('#drive-sync-direction-options input, #drive-sync-hydrate')) {
        (input as HTMLInputElement).disabled = disabled;
      }
      for (const input of this._dom.queryAll('[data-selective-folder]')) {
        (input as HTMLInputElement).disabled = disabled;
      }
      for (const input of this._dom.queryAll('[data-selective-path]')) {
        (input as HTMLInputElement).disabled = disabled;
      }
      const preview = this._dom.byId<HTMLButtonElement>('btn-preview-drive-sync');
      if (preview) preview.disabled = disabled;
    }

    private _driveSyncDirection(): DriveSyncDirection {
      const selected = this._dom.query('input[name="drive-sync-direction"]:checked', this._dom.byId('drive-sync-direction-options') || document) as HTMLInputElement | null;
      return selected?.value === 'cloud-to-local' ? 'cloud-to-local' : 'local-to-cloud';
    }

    private _driveSyncRequest(): DriveSyncRequest | null {
      if (!this._driveSyncScope) return null;
      const hydrate = this._driveSyncDirection() === 'cloud-to-local'
        && this._dom.byId<HTMLInputElement>('drive-sync-hydrate')?.checked === true;
      return {
        direction: this._driveSyncDirection(),
        scope: this._driveSyncScope.kind === 'all'
          ? { kind: 'all' }
          : { kind: 'selected', paths: [...(this._driveSyncScope.paths || [])] },
        hydrate,
      };
    }

    private async _previewDriveSync(): Promise<void> {
      const request = this._driveSyncRequest();
      if (!request) return;
      const button = this._dom.byId<HTMLButtonElement>('btn-preview-drive-sync');
      if (button) { button.disabled = true; button.textContent = 'Analisando…'; }
      this._driveSyncPreview = null;
      this._dom.byId<HTMLButtonElement>('btn-start-drive-sync')?.setAttribute('disabled', '');
      this._dom.toggleHidden('drive-sync-preview', false);
      this._dom.setText('drive-sync-preview-message', 'Montando prévia segura; ainda não houve alterações.');
      try {
        const response = await this._ipc.raw.previewDriveSync(request);
        if (!response?.ok || !response.data) {
          this._dom.setText('drive-sync-preview-message', response?.error || 'Não foi possível preparar a prévia. Nenhuma ação foi iniciada.');
          return;
        }
        if ('status' in response.data && response.data.status === 'busy') {
          this._dom.setText('drive-sync-preview-message', 'O serviço está ocupado. Tente novamente quando a operação atual terminar.');
          return;
        }
        if ('items' in response.data) {
          const itemHost = this._dom.byId('drive-sync-preview-items');
          if (itemHost) {
            itemHost.replaceChildren();
            for (const item of response.data.items.slice(0, 200)) {
              const listItem = document.createElement('li');
              listItem.textContent = `${this._safeDriveSyncRelativePath(item.path)} — ${this._driveSyncPlanStatusLabel(item.status)} (${this._driveSyncPlanReasonLabel(item.reason) || item.reason})`;
              itemHost.append(listItem);
            }
          }
          this._dom.setText('drive-sync-preview-message', 'Dry-run somente leitura concluído. Nenhum plano foi armazenado e nenhuma ação foi iniciada.');
          return;
        }
        const preview = response.data as DriveSyncPreview;
        if (preview.status !== 'ready' || !preview.planId || !Number.isSafeInteger(preview.planRevision)) {
          this._dom.setText('drive-sync-preview-message', 'A prévia recebida não é válida. Nenhuma ação foi iniciada.');
          return;
        }
        this._driveSyncPreview = preview;
        this._renderDriveSyncPreview(preview);
      } catch (error: unknown) {
        this._dom.setText('drive-sync-preview-message', this._driveSyncErrorMessage(error, 'Falha ao analisar. Nenhuma ação foi iniciada.'));
      } finally {
        if (button) { button.disabled = false; button.textContent = 'Analisar alterações'; }
      }
    }

    private _renderDriveSyncPreview(preview: DriveSyncPreview): void {
      const items = preview.plan?.items || [];
      const counts = new Map<DriveSyncPlanItem['status'], number>();
      for (const item of items) counts.set(item.status, (counts.get(item.status) || 0) + 1);
      const downloadEligibleLabel = preview.direction === 'cloud-to-local'
        ? preview.hydrate ? 'Prontos para hidratar bytes' : 'Prontos para criar placeholders sem baixar bytes'
        : 'Prontos para baixar / hidratar';
      const labels: Array<[DriveSyncPlanItem['status'], string]> = [
        ['upload-eligible', 'Prontos para enviar'],
        ['download-placeholder-eligible', downloadEligibleLabel],
        ['hydrate-explicit-only', 'Exigem hidratação explícita ou estão online-only'],
        ['unchanged', 'Sem alterações'],
        ['conflict', 'Conflitos — não serão sobrescritos'],
        ['skipped-unknown', 'Ignorados — estado desconhecido'],
        ['vanished', 'Ausentes — reverificar'],
      ];
      const countsHost = this._dom.byId('drive-sync-preview-counts');
      if (countsHost) {
        countsHost.replaceChildren();
        for (const [status, label] of labels) {
          const listItem = document.createElement('li');
          listItem.textContent = `${label}: ${counts.get(status) || 0}`;
          countsHost.append(listItem);
        }
      }
      const directionText = preview.direction === 'local-to-cloud' ? 'Local → nuvem' : 'Nuvem → local';
      this._dom.setText('drive-sync-preview-summary', `${directionText} · ${preview.eligibleItems} ação(ões) elegível(is) · ${Formatters.bytes(preview.eligibleBytes)} estimados`);

      const itemHost = this._dom.byId('drive-sync-preview-items');
      if (itemHost) {
        this._driveSyncExcludedSet().clear();
        const visible = items.slice(0, 200);
        this._renderDriveSyncSelectiveItems(preview, visible);
        const truncated = items.length > visible.length;
        this._dom.toggleHidden('drive-sync-preview-truncated', !truncated);
        if (truncated) this._dom.setText('drive-sync-preview-truncated', `Mostrando ${visible.length} de ${items.length} itens.`);
      }
      const expired = preview.expiresAt <= Date.now();
      const canStart = preview.eligibleItems > 0 && !preview.blockedByConflicts && !expired;
      const start = this._dom.byId<HTMLButtonElement>('btn-start-drive-sync');
      if (start) start.disabled = !canStart;
      const hydrate = preview.direction === 'cloud-to-local' && this._dom.byId<HTMLInputElement>('drive-sync-hydrate')?.checked === true;
      const conflictCount = counts.get('conflict') || 0;
      this._dom.setText('btn-start-drive-sync', preview.blockedByConflicts
        ? `Publicação bloqueada — ${conflictCount} conflito(s)`
        : preview.direction === 'local-to-cloud'
          ? `Enviar ${preview.eligibleItems} item(ns)`
          : `${hydrate ? 'Baixar' : 'Aplicar'} ${preview.eligibleItems} item(ns)`);
      this._dom.setText('drive-sync-preview-message', expired
        ? 'Esta prévia expirou. Analise novamente antes de iniciar.'
        : preview.blockedByConflicts
          ? `Publicação travada por ${conflictCount} conflito(s). Nenhum item deste escopo será aplicado; os arquivos locais e na nuvem permanecem preservados. Revise os itens e resolva o conflito na origem antes de analisar novamente.`
          : preview.eligibleItems === 0
            ? 'Não há ações elegíveis. Itens desconhecidos não serão alterados.'
            : 'Revise a lista. Nada será alterado até selecionar a ação acima.');
    }

    private _renderDriveSyncSelectiveItems(preview: DriveSyncPreview, items: DriveSyncPlanItem[]): void {
      const itemHost = this._dom.byId('drive-sync-preview-items');
      if (!itemHost) return;
      itemHost.replaceChildren();
      const tree = buildDriveSyncSelectiveTree(items);
      this._driveSyncSelectiveFolderPaths = new Map();
      const sizeByPath = new Map(items.map((item) => [item.path, typeof item.size === 'number' ? item.size : 0]));
      for (const node of tree) itemHost.append(this._buildDriveSyncSelectiveFolderEl(node, sizeByPath, preview));
      for (const item of items) {
        if (isDriveSyncEligibleStatus(item.status)) continue;
        const li = document.createElement('li');
        const path = this._safeDriveSyncRelativePath(item.path);
        const reason = this._driveSyncPlanReasonLabel(item.reason);
        li.textContent = `${path} — ${this._driveSyncPlanStatusLabel(item.status)}${reason ? ` (${reason})` : ''}`;
        itemHost.append(li);
      }
    }

    private _buildDriveSyncSelectiveFolderEl(node: DriveSyncSelectiveNode, sizeByPath: Map<string, number>, preview: DriveSyncPreview): HTMLLIElement {
      const li = document.createElement('li');
      const paths = selectiveFolderPaths(node);
      this._driveSyncSelectiveFolderPaths.set(node.path, paths);
      const bytes = paths.reduce((sum, itemPath) => sum + (sizeByPath.get(itemPath) || 0), 0);
      const label = document.createElement('label');
      label.className = 'drive-sync-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = paths.every((itemPath) => !this._driveSyncExcludedSet().has(itemPath));
      checkbox.indeterminate = !checkbox.checked;
      checkbox.disabled = preview.blockedByConflicts;
      checkbox.dataset.selectiveFolder = node.path;
      checkbox.setAttribute('aria-label', `Incluir pasta ${node.name} na sincronização`);
      checkbox.addEventListener('change', () => {
        const targetPaths = this._driveSyncSelectiveFolderPaths.get(node.path) || paths;
        if (checkbox.checked) targetPaths.forEach((itemPath) => this._driveSyncExcludedSet().delete(itemPath));
        else targetPaths.forEach((itemPath) => this._driveSyncExcludedSet().add(itemPath));
        this._refreshDriveSyncSelectiveControls(preview);
      });
      const nameSpan = document.createElement('span');
      nameSpan.className = 'drive-sync-tree-folder';
      nameSpan.textContent = node.name;
      const metaSpan = document.createElement('span');
      metaSpan.className = 'drive-sync-tree-meta';
      metaSpan.textContent = `${paths.length} item(ns) · ${Formatters.bytes(bytes)}`;
      label.append(checkbox, nameSpan, metaSpan);
      li.append(label);
      const childrenList = this._buildDriveSyncSelectiveChildrenEl(node, sizeByPath, preview);
      if (childrenList) li.append(childrenList);
      return li;
    }

    private _buildDriveSyncSelectiveChildrenEl(node: DriveSyncSelectiveNode, sizeByPath: Map<string, number>, preview: DriveSyncPreview): HTMLUListElement | null {
      if (node.itemPaths.length === 0 && node.children.length === 0) return null;
      const list = document.createElement('ul');
      list.className = 'drive-sync-tree';
      for (const itemPath of node.itemPaths) {
        list.append(this._buildDriveSyncSelectiveItemEl(itemPath, sizeByPath, preview));
      }
      for (const child of node.children) {
        list.append(this._buildDriveSyncSelectiveFolderEl(child, sizeByPath, preview));
      }
      return list;
    }

    private _buildDriveSyncSelectiveItemEl(itemPath: string, sizeByPath: Map<string, number>, preview: DriveSyncPreview): HTMLLIElement {
      const li = document.createElement('li');
      const label = document.createElement('label');
      label.className = 'drive-sync-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !this._driveSyncExcludedSet().has(itemPath);
      checkbox.disabled = preview.blockedByConflicts;
      checkbox.dataset.selectivePath = itemPath;
      checkbox.setAttribute('aria-label', `Incluir ${this._safeDriveSyncRelativePath(itemPath)} na sincronização`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) this._driveSyncExcludedSet().delete(itemPath);
        else this._driveSyncExcludedSet().add(itemPath);
        this._refreshDriveSyncSelectiveControls(preview);
      });
      const textSpan = document.createElement('span');
      textSpan.textContent = `${this._safeDriveSyncRelativePath(itemPath)} · ${Formatters.bytes(sizeByPath.get(itemPath) || 0)}`;
      label.append(checkbox, textSpan);
      li.append(label);
      return li;
    }

    private _refreshDriveSyncSelectiveControls(preview: DriveSyncPreview): void {
      for (const element of this._dom.queryAll('[data-selective-folder]')) {
        const input = element as HTMLInputElement;
        const paths = this._driveSyncSelectiveFolderPaths.get(input.dataset.selectiveFolder || '') || [];
        const excludedCount = paths.filter((itemPath) => this._driveSyncExcludedSet().has(itemPath)).length;
        input.checked = excludedCount === 0 && paths.length > 0;
        input.indeterminate = excludedCount > 0 && excludedCount < paths.length;
        input.disabled = preview.blockedByConflicts;
      }
      for (const element of this._dom.queryAll('[data-selective-path]')) {
        const input = element as HTMLInputElement;
        input.checked = !this._driveSyncExcludedSet().has(input.dataset.selectivePath || '');
        input.disabled = preview.blockedByConflicts;
      }
      const selected = collectDriveSyncSelectivePaths(preview.plan?.items || [], this._driveSyncExcludedSet());
      const expired = preview.expiresAt <= Date.now();
      const start = this._dom.byId<HTMLButtonElement>('btn-start-drive-sync');
      if (start) start.disabled = selected.count === 0 || preview.blockedByConflicts || expired;
      const hydrate = preview.direction === 'cloud-to-local' && this._dom.byId<HTMLInputElement>('drive-sync-hydrate')?.checked === true;
      const conflictCount = (preview.plan?.items || []).filter((item) => item.status === 'conflict').length;
      this._dom.setText('btn-start-drive-sync', preview.blockedByConflicts
        ? `Publicação bloqueada — ${conflictCount} conflito(s)`
        : preview.direction === 'local-to-cloud'
          ? `Enviar ${selected.count} item(ns)`
          : `${hydrate ? 'Baixar' : 'Aplicar'} ${selected.count} item(ns)`);
    }

    private _safeDriveSyncRelativePath(rawPath: string): string {
      if (typeof rawPath !== 'string' || !rawPath || /^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
        return 'Caminho relativo indisponível';
      }
      const segments = rawPath.replace(/\\/g, '/').split('/');
      if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return 'Caminho relativo indisponível';
      return segments.join('/');
    }

    private _driveSyncPlanStatusLabel(status: DriveSyncPlanItem['status']): string {
      const labels: Record<DriveSyncPlanItem['status'], string> = {
        'upload-eligible': 'pronto para enviar',
        'download-placeholder-eligible': 'pronto para baixar',
        'hydrate-explicit-only': 'online-only; requer decisão explícita',
        unchanged: 'sem alterações',
        conflict: 'conflito; sem sobrescrita',
        'skipped-unknown': 'ignorado; estado desconhecido',
        vanished: 'ausente; reverificar',
      };
      return labels[status];
    }

    private _driveSyncPlanReasonLabel(reason: string): string {
      if (reason === 'atomic-placeholder-create-unavailable') {
        return 'o provedor ainda não garante criação atômica sem sobrescrever arquivo local';
      }
      if (reason === 'parent-directory-metadata-unknown') return 'pasta pai não foi confirmada';
      if (reason === 'remote-content-metadata-incomplete') return 'metadata remota incompleta';
      return '';
    }

    private async _startDriveSyncJob(): Promise<void> {
      const preview = this._driveSyncPreview;
      if (!preview || this._driveSyncJobActive) return;
      if (preview.blockedByConflicts) {
        this._dom.setText('drive-sync-preview-message', 'Publicação bloqueada por conflito. Nenhum item foi aplicado; resolva o conflito na origem e gere uma nova prévia.');
        this._dom.byId<HTMLButtonElement>('btn-start-drive-sync')?.setAttribute('disabled', '');
        return;
      }
      if (preview.expiresAt <= Date.now()) {
        this._driveSyncPreview = null;
        this._dom.setText('drive-sync-preview-message', 'A prévia expirou. Analise novamente antes de iniciar.');
        this._dom.byId<HTMLButtonElement>('btn-start-drive-sync')?.setAttribute('disabled', '');
        return;
      }
      const button = this._dom.byId<HTMLButtonElement>('btn-start-drive-sync');
      if (button) button.disabled = true;
      this._dom.setText('drive-sync-preview-message', 'Revalidando a prévia…');
      try {
        let planId = preview.planId;
        let planRevision = preview.planRevision;
        if (this._driveSyncExcludedSet().size > 0) {
          const request = this._driveSyncRequest();
          const selected = collectDriveSyncSelectivePaths(preview.plan?.items || [], this._driveSyncExcludedSet());
          const paths = selected.paths.map((itemPath) => itemPath.startsWith('/') ? itemPath : `/${itemPath}`);
          if (!request || paths.length === 0) {
            this._dom.setText('drive-sync-preview-message', 'Nenhum item selecionado na subárvore. Marque ao menos uma pasta ou item.');
            if (button) button.disabled = false;
            return;
          }
          this._dom.setText('drive-sync-preview-message', 'Revalidando seleção…');
          const rePreviewResponse = await this._ipc.raw.previewDriveSync({ ...request, scope: { kind: 'selected', paths } });
          const rePreview = rePreviewResponse?.data as DriveSyncPreview | undefined;
          const rePreviewReady = rePreviewResponse?.ok === true && rePreview?.status === 'ready' && Boolean(rePreview?.planId) && Number.isSafeInteger(rePreview?.planRevision);
          if (!rePreviewReady || !rePreview || rePreview.eligibleItems === 0) {
            this._dom.setText('drive-sync-preview-message', 'Não foi possível revalidar a seleção. Nenhuma ação foi iniciada.');
            if (button) button.disabled = false;
            return;
          }
          planId = rePreview.planId;
          planRevision = rePreview.planRevision;
          this._driveSyncPreview = rePreview;
        }
        const response = await this._ipc.raw.startDriveSyncJob({ planId, planRevision });
        if (!response?.ok || !response.data) {
          this._dom.setText('drive-sync-preview-message', response?.error || 'Não foi possível iniciar. Nenhuma sincronização foi confirmada.');
          if (button) button.disabled = false;
          return;
        }
        const result = response.data;
        if (result.status === 'busy') {
          this._dom.setText('drive-sync-preview-message', 'O serviço está ocupado. Nenhuma sincronização foi iniciada.');
          if (button) button.disabled = false;
          return;
        }
        if (result.status !== 'started' || !result.jobId) {
          this._driveSyncPreview = null;
          const stale = Boolean(result.stalePaths?.length);
          this._dom.setText('drive-sync-preview-message', result.error === 'scope-blocked-by-conflicts'
            ? `Publicação bloqueada por conflito. ${result.stalePaths?.length || 0} conflito(s) impedem todo o escopo; nenhum arquivo foi alterado. Resolva na origem e gere nova prévia.`
            : stale
              ? 'Os itens mudaram desde a prévia. Analise novamente; nada foi aplicado com este plano.'
              : `Falha ao iniciar: ${result.error || 'nenhuma sincronização foi confirmada.'}`);
          if (button) button.disabled = stale;
          return;
        }
        this._driveSyncJobId = result.jobId;
        this._driveSyncJobActive = true;
        this._setDriveSyncOptionsDisabled(true);
        this._driveSyncPreview = null;
        this._dom.toggleHidden('drive-sync-preview', true);
        this._dom.toggleHidden('drive-sync-job', false);
        this._dom.setText('drive-sync-job-title', 'Sincronização em andamento');
        this._dom.setText('drive-sync-job-status', 'Preparando…');
        this._pollDriveSyncJob();
        if (this._driveSyncPollTimer) clearInterval(this._driveSyncPollTimer);
        this._driveSyncPollTimer = setInterval(() => this._pollDriveSyncJob(), 900);
      } catch (error: unknown) {
        this._dom.setText('drive-sync-preview-message', this._driveSyncErrorMessage(error, 'Falha ao iniciar. Verifique o estado e gere uma nova prévia antes de tentar novamente.'));
        if (button) button.disabled = false;
      }
    }

    private async _pollDriveSyncJob(): Promise<void> {
      const jobId = this._driveSyncJobId;
      if (!jobId || this._driveSyncPollInFlight) return;
      this._driveSyncPollInFlight = true;
      try {
        const response = await this._ipc.raw.getDriveSyncJob(jobId);
        if (!response?.ok) {
          this._dom.setText('drive-sync-job-status', 'Estado temporariamente indisponível; tentando consultar novamente.');
          return;
        }
        if (!response.data) {
          this._finishDriveSyncPolling('failed');
          this._dom.setText('drive-sync-job-status', 'Não foi possível recuperar o job. O resultado permanece desconhecido.');
          return;
        }
        this._renderDriveSyncJob(response.data);
      } catch (error: unknown) {
        this._dom.setText('drive-sync-job-status', this._driveSyncErrorMessage(error, 'Estado temporariamente indisponível; tentando consultar novamente.'));
      } finally {
        this._driveSyncPollInFlight = false;
      }
    }

    private _driveSyncTopFolder(rawPath: string): string | null {
      const segments = String(rawPath || '').replace(/^\//, '').split('/').filter(Boolean);
      return segments.length > 0 ? `/${segments[0]}` : null;
    }

    private _recordDriveSyncFolderErrors(job: DriveSyncJobSnapshot): void {
      const countsByTop = new Map<string, number>();
      const touchedTops = new Set<string>();
      for (const item of job.items || []) {
        const top = this._driveSyncTopFolder(item.path);
        if (!top) continue;
        touchedTops.add(top);
        if (item.state === 'conflict' || item.state === 'failed') {
          countsByTop.set(top, (countsByTop.get(top) || 0) + 1);
        }
      }
      if (job.scope?.kind === 'selected') {
        for (const scopePath of job.scope.paths || []) {
          const top = this._driveSyncTopFolder(scopePath);
          if (top) touchedTops.add(top);
        }
      }
      for (const top of touchedTops) {
        const count = countsByTop.get(top) || 0;
        if (count > 0) this._driveSyncFolderErrors.set(top, count);
        else this._driveSyncFolderErrors.delete(top);
      }
    }

    private _renderDriveSyncJob(job: DriveSyncJobSnapshot): void {
      const active = job.state === 'queued' || job.state === 'running' || job.state === 'cancelling';
      const statuses: Record<DriveSyncJobSnapshot['state'], string> = {
        queued: 'Na fila', running: 'Em andamento', cancelling: 'Cancelando…',
        cancelled: 'Cancelada; nem todos os itens foram processados.',
        completed: 'Concluída', partial: 'Concluída parcialmente; revise conflitos e falhas.',
        failed: 'Falha; a operação não foi concluída.',
      };
      const counts = new Map<DriveSyncJobItem['state'], number>();
      for (const item of job.items || []) counts.set(item.state, (counts.get(item.state) || 0) + 1);
      const issues = ['conflict', 'skipped-unknown', 'vanished', 'hydrate-explicit-only', 'failed', 'cancelled'] as const;
      const hasIssues = issues.some((state) => (counts.get(state) || 0) > 0);
      const status = job.state === 'completed' && hasIssues
        ? 'Concluída com itens não aplicados; revise conflitos, ignorados e falhas.'
        : statuses[job.state];
      this._dom.setText('drive-sync-job-title', `${job.direction === 'local-to-cloud' ? 'Local → nuvem' : 'Nuvem → local'} · ${job.scope.kind === 'all' ? 'Tudo' : 'Selecionados'}`);
      this._dom.setText('drive-sync-job-status', status);
      const progress = this._dom.byId<HTMLProgressElement>('drive-sync-job-progress');
      if (progress) {
        progress.max = Math.max(1, job.totalItems);
        progress.value = Math.max(0, Math.min(job.finishedItems, job.totalItems));
        if (job.totalItems <= 0) progress.removeAttribute('value');
      }
      this._dom.setText('drive-sync-job-counts', `${job.finishedItems}/${job.totalItems} itens · ${counts.get('done') || 0} concluídos · ${counts.get('conflict') || 0} conflitos · ${counts.get('skipped-unknown') || 0} ignorados · ${counts.get('failed') || 0} falhas`);
      const bytes = this._dom.byId('drive-sync-job-bytes');
      this._dom.toggleHidden('drive-sync-job-bytes', !(job.bytesTotal > 0));
      if (job.bytesTotal > 0) this._dom.setText('drive-sync-job-bytes', `${Formatters.bytes(job.bytesDone)} / ${Formatters.bytes(job.bytesTotal)}`);
      this._dom.setText('drive-sync-job-current', job.currentPath ? `Atual: ${this._safeDriveSyncRelativePath(job.currentPath)}` : '');
      const issueList = this._dom.byId('drive-sync-job-issues');
      if (issueList) {
        issueList.replaceChildren();
        for (const item of (job.items || []).filter((entry) => issues.includes(entry.state as typeof issues[number])).slice(0, 50)) {
          const listItem = document.createElement('li');
          const reason = this._driveSyncPlanReasonLabel(item.reason);
          listItem.textContent = `${this._safeDriveSyncRelativePath(item.path)} — ${this._driveSyncJobItemLabel(item.state)}${reason ? ` (${reason})` : ''}`;
          issueList.append(listItem);
        }
      }
      const cancel = this._dom.byId<HTMLButtonElement>('btn-cancel-drive-sync');
      if (cancel) {
        cancel.disabled = !active || job.state === 'cancelling';
        cancel.textContent = job.state === 'cancelling' ? 'Cancelando…' : 'Cancelar';
      }
      this._driveSyncJobActive = active;
      this._setDriveSyncCloseLocked(active);
      this._setDriveSyncOptionsDisabled(active);
      if (!active) {
        this._recordDriveSyncFolderErrors(job);
        this._finishDriveSyncPolling(job.state, hasIssues);
        this._renderFolderTree();
      }
    }

    private _driveSyncJobItemLabel(state: DriveSyncJobItem['state']): string {
      const labels: Partial<Record<DriveSyncJobItem['state'], string>> = {
        conflict: 'conflito; sem sobrescrita',
        'skipped-unknown': 'ignorado; estado desconhecido',
        vanished: 'ausente; reverificar',
        'hydrate-explicit-only': 'não hidratado',
        failed: 'falha',
        cancelled: 'cancelado',
      };
      return labels[state] || 'não aplicado';
    }

    private _finishDriveSyncPolling(state: DriveSyncJobSnapshot['state'] | 'failed', hasIssues = false): void {
      if (this._driveSyncPollTimer) clearInterval(this._driveSyncPollTimer);
      this._driveSyncPollTimer = null;
      this._driveSyncJobActive = false;
      this._setDriveSyncCloseLocked(false);
      const cancel = this._dom.byId<HTMLButtonElement>('btn-cancel-drive-sync');
      if (cancel) cancel.disabled = true;
      if (state !== 'completed') return;
      this._showFileToast(hasIssues
        ? 'A operação terminou; revise conflitos, ignorados e falhas antes de considerar tudo sincronizado.'
        : 'Sincronização concluída.');
    }

    private async _cancelDriveSyncJob(): Promise<void> {
      const jobId = this._driveSyncJobId;
      if (!jobId || !this._driveSyncJobActive) return;
      const button = this._dom.byId<HTMLButtonElement>('btn-cancel-drive-sync');
      if (button) { button.disabled = true; button.textContent = 'Cancelando…'; }
      this._dom.setText('drive-sync-job-status', 'Pedido de cancelamento enviado; aguardando confirmação cooperativa…');
      try {
        const response = await this._ipc.raw.cancelDriveSyncJob(jobId);
        if (!response?.ok) {
          if (button) { button.disabled = false; button.textContent = 'Cancelar'; }
          this._dom.setText('drive-sync-job-status', response?.error || 'Não foi possível confirmar o cancelamento. O job continua sendo consultado.');
          return;
        }
        if (response.data) this._renderDriveSyncJob(response.data);
      } catch (error: unknown) {
        if (button) { button.disabled = false; button.textContent = 'Cancelar'; }
        this._dom.setText('drive-sync-job-status', this._driveSyncErrorMessage(error, 'Não foi possível confirmar o cancelamento. O job continua sendo consultado.'));
      }
    }

    private async _forceLocalCloudSync(): Promise<void> {
      const result = await this._ipc.call<{ status: 'completed' | 'busy' }>(this._dom.byId('btnForceLocalCloudSync'), 'forceLocalCloudSync');
      if (!result) return;
      this._showFileToast(result.status === 'busy'
        ? 'Verificação local → nuvem não iniciada: há uma operação em andamento. Tente novamente; esta ação não baixa alterações da nuvem.'
        : 'Verificação local → nuvem concluída; alterações elegíveis foram encaminhadas à fila normal de envio. Esta ação não baixa alterações da nuvem.');
    }

    private async _clearNvmeCache(): Promise<void> {
      if (!confirm('Limpar o cache local NVMe? Arquivos poderão precisar ser baixados novamente.')) return;
      const button = this._dom.byId('btn-clear-nvme-cache');
      const rawApi = this._ipc.raw;
      const method = rawApi.nvmeCacheClear ? 'nvmeCacheClear' : 'limparPrevias';
      const result = await this._ipc.call(button, method);
      if (result !== null) this._applyCacheClearedUi();
    }

    private _applyCacheClearedUi(): void {
      this._dom.setText('nvme-cache-usage', '0,0 / 10 GB');
      const bar = this._dom.byId('nvme-cache-bar');
      if (bar) bar.style.width = '0%';
      this._showFileToast('Cache local NVMe limpo.');
    }

    private _renderBreadcrumb(): void {
      const host = this._dom.byId('drive-breadcrumb');
      if (host) renderFileBreadcrumb(host, resolveFilesRootLabel(this._lastState), this._currentDir, (dir) => void this.load(dir));
    }

    // Forest depends only on the pastas array and the current listing array.
    // Expand/collapse toggles re-render with the same arrays, so rebuilding
    // the forest per toggle was pure duplicated work in toggle storms.
    private _folderForestFor(pastas: FolderInfo[]): TreeFolderNode[] {
      const pastasKey = pastas.length > 0 ? pastas : (this._emptyPastas ??= []);
      const cache = this._folderForestCache;
      if (cache && cache.pastas === pastasKey && cache.entries === this._entries) return cache.forest;
      const forest = buildFileFolderTree(pastas, this._entries);
      this._folderForestCache = { pastas: pastasKey, entries: this._entries, forest };
      return forest;
    }

    private _renderFolderTree(): void {
      const treeHost = this._dom.byId('folder-tree');
      if (!treeHost) return;
      const pastas = this._lastState?.sync?.pastas || [];
      const focusedBefore = document.activeElement as HTMLElement | null;
      const focusKey = focusedBefore && treeHost.contains(focusedBefore) ? this._focusKeyOf(focusedBefore) : null;
      const paneHidden = !!treeHost.closest?.('.hidden');
      const paneReturning = this._folderPaneWasHidden && !paneHidden;
      this._folderPaneWasHidden = paneHidden;
      if (focusKey) this._lastPaneFocusKey = focusKey;
      const driveSyncDialogOpen = this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.open === true;
      const restoreOnReturn = paneReturning && !focusKey && !driveSyncDialogOpen;
      const restoreKey = focusKey || (restoreOnReturn ? this._lastPaneFocusKey : null);
      if (restoreOnReturn) this._lastPaneFocusKey = null;
      if (paneReturning) this._treeAnnouncementGeneration = (this._treeAnnouncementGeneration || 0) + 1;
      this._renderFolderPaneRootline();
      treeHost.replaceChildren();
      if (this._listingError) {
        treeHost.append(filesMakeSpan(this._listingError, 'tree-empty'), this._buildListingRetryButton());
        this._restorePaneFocus(restoreKey, treeHost, restoreOnReturn);
        return;
      }
      if (pastas.length === 0) {
        if (!paneHidden) this._announceFolderErrorTransitions(pastas);
        const nodes = this._folderForestFor(pastas);
        if (nodes.length === 0) { treeHost.append(filesMakeSpan('Nenhuma pasta mapeada', 'tree-empty')); this._restorePaneFocus(restoreKey, treeHost, restoreOnReturn); return; }
        renderFileTreeNodes(treeHost, nodes, this._currentDir, this._renderCallbacks());
        this._restorePaneFocus(restoreKey, treeHost, restoreOnReturn);
        return;
      }
      const forest = this._folderForestFor(pastas);
      const pendingCounts = buildSyncedFolderPendingCounts(this._lastState?.sync);
      const activePath = this._activeSyncedFolderPath(pastas);
      for (const pasta of pastas) {
        treeHost.append(this._buildSyncedFolderCard(pasta, pasta.path === activePath, forest, pendingCounts));
      }
      if (!paneHidden) this._announceFolderErrorTransitions(pastas);
      this._restorePaneFocus(restoreKey, treeHost, restoreOnReturn);
    }

    private _focusKeyOf(el: HTMLElement): string {
      const card = el.closest?.('[data-folder-path]') as HTMLElement | null;
      const identity = el.dataset?.path || el.title || el.getAttribute('aria-label') || '';
      // No text segment: labels/counts mutate on state change (pause swap,
      // item counts) and would break restore. Uniqueness without text:
      // folder segment scopes card controls, dataset.path scopes tree rows,
      // aria-label scopes the listing retry button.
      return `${card?.dataset.folderPath || ''}|${el.className}|${identity}`;
    }

    // The pane is rebuilt wholesale per render, which drops focus to <body>
    // when the focused control is replaced. Restore it by identity key when
    // (and only when) the previously focused node died and its replacement
    // exists; a removed control simply stays unfocused (no dead-node focus).
    private _restorePaneFocus(key: string | null, treeHost: HTMLElement, force = false): void {
      if (!key) return;
      const active = document.activeElement as HTMLElement | null;
      if (force && active && treeHost.contains(active)) return;
      if (!force && active && active !== document.body && active.isConnected) return;
      const replacement = [...treeHost.querySelectorAll<HTMLButtonElement>('button')].find((b) => this._focusKeyOf(b) === key);
      replacement?.focus();
    }

    // Tree expand/collapse is a state change screen readers do not hear from
    // the rebuilt rows alone; announce it once per toggle through its own
    // polite region (never the error announcer, never on plain re-renders).
    private _bindTreeAnnouncementVisibilityGuard(): void {
      const paneSection = this._dom.byId('folder-tree')?.parentElement;
      if (!paneSection || typeof MutationObserver !== 'function') return;
      this._treePaneSectionHidden = paneSection.classList.contains('hidden');
      new MutationObserver(() => {
        const nowHidden = paneSection.classList.contains('hidden');
        if (nowHidden === this._treePaneSectionHidden) return;
        this._treePaneSectionHidden = nowHidden;
        this._treeAnnouncementGeneration = (this._treeAnnouncementGeneration || 0) + 1;
      }).observe(paneSection, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }

    private _announceFolderTreeState(path: string, expanded: boolean): void {
      const paneSection = this._dom.byId('folder-tree')?.parentElement;
      if (paneSection) {
        const nowHidden = paneSection.classList.contains('hidden');
        if (this._treePaneSectionHidden !== null && nowHidden !== this._treePaneSectionHidden) {
          this._treeAnnouncementGeneration = (this._treeAnnouncementGeneration || 0) + 1;
        }
        this._treePaneSectionHidden = nowHidden;
      }
      const name = path.slice(path.lastIndexOf('/') + 1) || path;
      this._pendingTreeAnnouncement = `${name} ${expanded ? 'expandida' : 'recolhida'}.`;
      if (this._treeAnnouncementQueued) return;
      this._treeAnnouncementQueued = true;
      const announcer = this._dom.byId('folder-tree-announcer');
      const generation = this._treeAnnouncementGeneration || 0;
      setTimeout(() => {
        this._treeAnnouncementQueued = false;
        const text = this._pendingTreeAnnouncement;
        this._pendingTreeAnnouncement = null;
        if (!text || !announcer || announcer !== this._dom.byId('folder-tree-announcer')) return;
        if (generation !== (this._treeAnnouncementGeneration || 0)) return;
        if (!announcer.isConnected || announcer.closest?.('.hidden')) return;
        announcer.textContent = text;
      }, 0);
    }

    // Cards are rebuilt wholesale each render, so their state changes are not
    // announced by themselves. Announce only transitions (appear/change/clear)
    // through the persistent polite region; never on the first snapshot and
    // never by moving focus. Catalog messages are shown verbatim.
    private _announceFolderErrorTransitions(pastas: FolderInfo[]): void {
      const erros = this._lastState?.sync?.errosPorPasta || {};
      const current = new Map<string, string>();
      for (const pasta of pastas) {
        const entry = pasta.chave ? erros[pasta.chave] : undefined;
        if (entry) current.set(pasta.chave, typeof entry.message === 'string' ? entry.message : '');
      }
      const seen = this._folderErrorSnapshotSeen;
      const previous = this._prevFolderErrorMessages || new Map<string, string>();
      this._prevFolderErrorMessages = current;
      this._folderErrorSnapshotSeen = true;
      if (!seen) return;
      const titleOf = (chave: string): string => {
        const pasta = pastas.find((candidate) => candidate.chave === chave);
        return pasta ? (pasta.title || pasta.path || chave) : chave;
      };
      const parts: string[] = [];
      for (const [chave, message] of current) {
        if (previous.get(chave) !== message) parts.push(message ? `${titleOf(chave)}: ${message}` : `Erro na sincronização da pasta ${titleOf(chave)}.`);
      }
      for (const chave of previous.keys()) {
        if (current.has(chave)) continue;
        if (!pastas.some((candidate) => candidate.chave === chave)) continue;
        parts.push(`${titleOf(chave)}: erro resolvido.`);
      }
      if (!parts.length) return;
      const announcer = this._dom.byId('folder-error-announcer');
      if (announcer) announcer.textContent = parts.join(' ');
    }

    private _renderFolderPaneRootline(): void {
      const state = this._lastState;
      const vaultUnlocked = state?.vault?.status === 'desbloqueado';
      const parts = ['1 conta', vaultUnlocked ? 'cofre desbloqueado' : null, resolveFilesRootLabel(state)].filter(Boolean);
      this._dom.setText('folder-pane-rootline', parts.join(' · '));
    }

    private _activeSyncedFolderPath(pastas: FolderInfo[]): string | null {
      let best: string | null = null;
      for (const pasta of pastas) {
        const root = pasta.path || '/';
        const isAncestor = this._currentDir === root || this._currentDir.startsWith(`${root}/`);
        if (isAncestor && (!best || root.length > best.length)) best = root;
      }
      return best;
    }

    private _buildSyncedFolderCard(pasta: FolderInfo, isActive: boolean, forest: TreeFolderNode[], pendingCounts?: Map<string, number>): HTMLElement {
      const { Icons } = TeleVaultUI;
      const resolved = resolveSyncedFolderState(pasta, this._lastState?.sync, this._driveSyncFolderErrors.get(pasta.path) || 0, pendingCounts?.get(pasta.title || (pasta.path || '').replace(/^\/+/, '')));
      const card = document.createElement('div');
      card.className = `syncfolder${isActive ? ' active' : ''}`;
      card.dataset.folderPath = pasta.path;
      const top = document.createElement('div');
      top.className = 'sf-top';
      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'sf-name-btn';
      nameBtn.title = pasta.path;
      const displayName = pasta.title || (pasta.path || '').replace(/^\/+/, '');
      nameBtn.append(Icons.folder(`ico-16 ${this._syncedFolderIconClass(resolved.kind)}`), filesMakeSpan(displayName, 'tree-label'));
      nameBtn.addEventListener('click', () => void this.load(pasta.path));
      const pill = document.createElement('span');
      pill.className = this._syncedFolderPillClass(resolved.kind);
      if (resolved.kind === 'synced') {
        const dot = document.createElement('span');
        dot.className = 'dot-green-sm';
        pill.append(dot, filesMakeSpan(resolved.label));
      } else {
        pill.textContent = resolved.label;
      }
      top.append(nameBtn, pill);
      const meta = document.createElement('div');
      meta.className = 'sf-meta';
      const sizePart = typeof pasta.bytes === 'number' && pasta.bytes > 0 ? ` · ${Formatters.bytes(pasta.bytes)}` : '';
      const subline = resolved.subline || `canal E2EE · ${pasta.arquivos || 0} arquivo(s)${sizePart}`;
      meta.append(filesMakeSpan(subline, 'sf-sub'));
      if (resolved.actionLabel) {
        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'sf-act';
        actionBtn.textContent = resolved.actionLabel;
        actionBtn.addEventListener('click', () => this._onSyncedFolderAction(pasta, resolved.kind));
        meta.append(actionBtn);
      }
      card.append(top, meta);
      if (isActive) this._appendSyncedFolderSubtree(card, pasta, forest);
      return card;
    }

    private _appendSyncedFolderSubtree(card: HTMLElement, pasta: FolderInfo, forest: TreeFolderNode[]): void {
      const wrap = document.createElement('div');
      wrap.className = 'sf-tree';
      const treeNode = forest.find((node) => node.path === pasta.path);
      if (treeNode && treeNode.children.length > 0) {
        this._fillSubtreeState(treeNode, pasta);
        renderFileTreeNodes(wrap, treeNode.children, this._currentDir, this._renderCallbacks());
      }
      card.append(wrap);
    }

    private _syncedFolderIconClass(kind: SyncedFolderStateKind): string {
      if (kind === 'error') return 'text-err';
      if (kind === 'pending') return 'text-amber';
      if (kind === 'paused') return 'text-muted';
      return 'text-cyan';
    }

    private _syncedFolderPillClass(kind: SyncedFolderStateKind): string {
      if (kind === 'error') return 'badge-err-sm';
      if (kind === 'pending') return 'file-state-pill folder';
      if (kind === 'paused') return 'file-state-pill paused';
      return 'badge-green-sm';
    }

    private _onSyncedFolderAction(pasta: FolderInfo, kind: SyncedFolderStateKind): void {
      if (kind === 'synced') { void this._pauseSyncedFolder(pasta); return; }
      if (kind === 'paused' && !pasta.off) { this._showFileToast('Retome a sincronização nas configurações para continuar.'); return; }
      if (kind === 'paused') { void this._reactivateSyncedFolder(pasta); return; }
      if (kind === 'error' && !pasta.apagado) { this._openDriveSyncDialog({ kind: 'selected', paths: [pasta.path] }); return; }
      if (kind === 'pending') { this._openDriveSyncDialog({ kind: 'selected', paths: [pasta.path] }); return; }
      void this.load(pasta.path);
    }

    private async _pauseSyncedFolder(pasta: FolderInfo): Promise<void> {
      const res = await this._ipc.call<unknown>(null, 'pausarPasta', pasta.chave);
      if (res !== null) {
        this._showFileToast(`Pasta ${pasta.title || pasta.path} pausada (fora da unidade).`);
        await this.load(this._currentDir);
        return;
      }
      this._showFileToast(`Não foi possível pausar a pasta ${pasta.title || pasta.path}.`);
    }

    private _fillSubtreeState(root: TreeFolderNode, pasta: FolderInfo): void {
      const fillState = pasta.apagado ? 'error' : pasta.off ? 'paused' : null;
      if (!fillState) return;
      const stack = [...root.children];
      while (stack.length > 0) {
        const node = stack.pop() as TreeFolderNode;
        if (node.state === undefined) node.state = fillState;
        stack.push(...node.children);
      }
    }
    private async _reactivateSyncedFolder(pasta: FolderInfo): Promise<void> {
      const res = await this._ipc.call<unknown>(null, 'reativarPasta', pasta.chave);
      if (res !== null) {
        this._showFileToast(`Pasta ${pasta.title || pasta.path} trazida de volta à unidade.`);
        await this.load(this._currentDir);
        return;
      }
      this._showFileToast(`Não foi possível trazer a pasta ${pasta.title || pasta.path} de volta.`);
    }

    private _toggleCreateFolderRow(forceOpen?: boolean): void {
      const row = this._dom.byId('folder-create-row');
      if (!row) return;
      const open = forceOpen === undefined ? row.classList.contains('hidden') : forceOpen;
      this._dom.toggleHidden('folder-create-row', !open);
      this._dom.byId('btn-create-folder')?.setAttribute('aria-expanded', String(open));
      if (open) {
        const input = this._dom.byId<HTMLInputElement>('inp-new-folder');
        if (input && !input.value.trim()) input.value = this._suggestedFolderName();
        input?.focus();
      } else {
        this._dom.byId('btn-create-folder')?.focus();
      }
    }

    private _suggestedFolderName(): string {
      const names = new Set(this._entries.map((entry) => entry.name));
      if (!names.has('Nova pasta')) return 'Nova pasta';
      let suffix = 2;
      while (names.has(`Nova pasta ${suffix}`)) suffix += 1;
      return `Nova pasta ${suffix}`;
    }

    private async _createFolderFromPane(): Promise<void> {
      const input = this._dom.byId<HTMLInputElement>('inp-new-folder');
      const name = (input?.value || '').trim().replace(/\/+$/, '');
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes(':')) {
        this._showFileToast('Informe um nome de pasta válido, sem barras.');
        return;
      }
      const relPath = this._currentDir === '/' ? `/${name}` : `${this._currentDir}/${name}`;
      const button = this._dom.byId<HTMLButtonElement>('btn-confirm-create-folder');
      const res = await this._ipc.call<{ path: string }>(button, 'criarPastaDrive', relPath);
      if (res === null) return;
      if (input) input.value = '';
      this._toggleCreateFolderRow(false);
      this._showFileToast(`Pasta ${name} criada.`);
      await this.load(this._currentDir);
    }

    private _openFolderWizard(): void {
      this._wizardPickedFiles = [];
      this._populateWizardExistingChannels();
      const dialog = this._dom.byId<HTMLDialogElement>('folder-wizard-dialog');
      if (dialog && !dialog.open) dialog.showModal();
      this._refreshFolderWizard();
    }

    private _closeFolderWizard(): void {
      this._dom.byId<HTMLDialogElement>('folder-wizard-dialog')?.close();
    }

    private _populateWizardExistingChannels(): void {
      const select = this._dom.byId<HTMLSelectElement>('sel-wizard-channel-existing');
      if (!select) return;
      select.replaceChildren();
      const pastas = this._lastState?.sync?.pastas || [];
      for (const pasta of pastas) {
        const option = document.createElement('option');
        option.value = pasta.path;
        option.textContent = `${pasta.title || pasta.path} (${pasta.arquivos || 0} itens)`;
        select.append(option);
      }
      select.value = pastas[0]?.path || '';
    }

    private _wizardChannelMode(): 'novo' | 'existente' {
      return this._dom.byId<HTMLInputElement>('wizard-channel-existing-radio')?.checked ? 'existente' : 'novo';
    }

    private _wizardSyncMode(): 'placeholders' | 'materializar' {
      return this._dom.byId<HTMLInputElement>('wizard-mode-materialize-radio')?.checked ? 'materializar' : 'placeholders';
    }

    private _wizardLocalPath(): string {
      return (this._dom.byId<HTMLInputElement>('inp-wizard-local-path')?.value || '').trim();
    }

    private _wizardChannelName(): string {
      if (this._wizardChannelMode() === 'existente') return '';
      const typed = (this._dom.byId<HTMLInputElement>('inp-wizard-channel-name')?.value || '').trim();
      return typed || deriveWizardFolderName(this._wizardLocalPath());
    }

    private _isFolderWizardValid(): boolean {
      if (!isWizardLocalPathValid(this._wizardLocalPath())) return false;
      if (this._wizardChannelMode() === 'novo') return this._wizardChannelName().length > 0;
      return Boolean(this._dom.byId<HTMLSelectElement>('sel-wizard-channel-existing')?.value);
    }

    private _refreshFolderWizard(): void {
      const mode = this._wizardChannelMode();
      this._dom.toggleHidden('wizard-channel-new-wrap', mode !== 'novo');
      this._dom.toggleHidden('wizard-channel-existing-wrap', mode !== 'existente');
      if (mode === 'novo') {
        const input = this._dom.byId<HTMLInputElement>('inp-wizard-channel-name');
        if (input && !input.value.trim()) input.value = deriveWizardFolderName(this._wizardLocalPath());
      }
      for (const el of this._dom.queryAll('[data-wizard-root]')) {
        el.textContent = resolveFilesRootLabel(this._lastState);
      }
      this._refreshWizardChannelConflict();
      this._refreshWizardReview();
      const confirm = this._dom.byId<HTMLButtonElement>('btn-wizard-confirm');
      if (confirm) confirm.disabled = !this._isFolderWizardValid();
    }

    private _refreshWizardChannelConflict(): void {
      const conflict = this._dom.byId('wizard-channel-conflict');
      if (!conflict) return;
      const pasta = this._wizardExistingPasta();
      if (this._wizardChannelMode() !== 'existente' || !pasta || !(pasta.arquivos && pasta.arquivos > 0)) {
        this._dom.toggleHidden('wizard-channel-conflict', true);
        return;
      }
      conflict.textContent = `Aviso: este canal já tem ${pasta.arquivos} itens. Nada é sobrescrito sem prévia.`;
      this._dom.toggleHidden('wizard-channel-conflict', false);
    }

    private _wizardExistingPasta(): FolderInfo | null {
      const value = this._dom.byId<HTMLSelectElement>('sel-wizard-channel-existing')?.value || '';
      return (this._lastState?.sync?.pastas || []).find((pasta) => pasta.path === value) || null;
    }

    private _refreshWizardReview(): void {
      const host = this._dom.byId('folder-wizard-review');
      if (!host) return;
      host.replaceChildren();
      const localPath = this._wizardLocalPath() || '—';
      const channelText = this._wizardChannelMode() === 'novo'
        ? `canal novo ${this._wizardChannelName() || '—'}`
        : `canal existente ${this._wizardExistingPasta()?.title || '—'}`;
      const modeText = this._wizardSyncMode() === 'materializar' ? 'materializar tudo' : 'placeholders online-only';
      const filesText = this._wizardPickedFiles.length > 0 ? ` · ${this._wizardPickedFiles.length} arquivo(s) escolhido(s)` : '';
      for (const line of [`Local: ${localPath}`, `Destino: ${channelText} · ${modeText}${filesText}`]) {
        const li = document.createElement('li');
        li.textContent = line;
        host.append(li);
      }
    }

    private _onWizardFolderPicked(input: HTMLInputElement): void {
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      this._wizardPickedFiles = files;
      const pickedPath = this._resolveLocalPath(files[0]);
      const localInput = this._dom.byId<HTMLInputElement>('inp-wizard-local-path');
      if (localInput && pickedPath) {
        localInput.value = pickedPath.replace(/[\\/][^\\/]*$/, '');
      }
      input.value = '';
      const nameInput = this._dom.byId<HTMLInputElement>('inp-wizard-channel-name');
      if (nameInput && !nameInput.value.trim()) nameInput.value = deriveWizardFolderName(localInput?.value || '');
      this._refreshFolderWizard();
    }

    private async _confirmFolderWizard(): Promise<void> {
      if (!this._isFolderWizardValid()) return;
      const button = this._dom.byId<HTMLButtonElement>('btn-wizard-confirm');
      const channelMode = this._wizardChannelMode();
      let folderPath = '';
      if (channelMode === 'novo') {
        const channelName = this._wizardChannelName();
        const res = await this._ipc.call<{ path?: string }>(button, 'criarCanalPasta', channelName);
        if (res === null) return;
        folderPath = res.path || `/${channelName}`;
      } else {
        const pasta = this._wizardExistingPasta();
        if (!pasta) return;
        folderPath = pasta.path;
      }
      const pickedFiles = this._wizardPickedFiles;
      this._wizardPickedFiles = [];
      this._closeFolderWizard();
      await this.load(folderPath);
      if (pickedFiles.length > 0) {
        this._queueFolderUpload(pickedFiles, true);
        this._openUploadModal();
        this._showFileToast(`Pasta ${folderPath} pronta — confirme o envio dos arquivos locais para o canal.`);
        return;
      }
      if (this._wizardSyncMode() === 'materializar' && channelMode === 'existente') {
        this._openMaterializeWizardFolder(folderPath);
        return;
      }
      this._showFileToast(`Pasta sincronizada ${folderPath} criada.`);
    }

    private _openMaterializeWizardFolder(folderPath: string): void {
      this._openDriveSyncDialog({ kind: 'selected', paths: [folderPath] });
      const cloudRadio = this._dom.query('input[name="drive-sync-direction"][value="cloud-to-local"]', this._dom.byId('drive-sync-direction-options') || document) as HTMLInputElement | null;
      if (cloudRadio) cloudRadio.checked = true;
      const hydrate = this._dom.byId<HTMLInputElement>('drive-sync-hydrate');
      if (hydrate) hydrate.checked = true;
      this._updateDriveSyncHydrateVisibility();
    }

    private _readPersistedViewMode(): 'list' | 'grid' {
      try {
        return window.localStorage?.getItem(this._viewModeStorageKey) === 'grid' ? 'grid' : 'list';
      } catch {
        return 'list';
      }
    }

    private _persistViewMode(mode: 'list' | 'grid'): void {
      try {
        window.localStorage?.setItem(this._viewModeStorageKey, mode);
      } catch {
        return;
      }
    }

    private _toggleSort(key: DriveEntrySortKey): void {
      if (this._sortKey === key) {
        this._sortDirection = this._sortDirection === 'asc' ? 'desc' : 'asc';
      } else {
        this._sortKey = key;
        this._sortDirection = 'asc';
      }
      this._renderEntries();
    }

    private _applySortHeaders(): void {
      const headers: Array<{ key: DriveEntrySortKey; id: string }> = [
        { key: 'name', id: 'files-th-name' },
        { key: 'size', id: 'files-th-size' },
        { key: 'state', id: 'files-th-state' },
      ];
      for (const header of headers) {
        const el = this._dom.byId(header.id);
        if (!el) continue;
        el.setAttribute('aria-sort', this._sortKey === header.key ? (this._sortDirection === 'asc' ? 'ascending' : 'descending') : 'none');
      }
      for (const btn of this._dom.queryAll('[data-sort-key]')) {
        btn.classList.toggle('active', btn.dataset.sortKey === this._sortKey);
      }
    }

    private _selectCategory(activeBtn: HTMLElement): void {
      this._category = activeBtn.dataset.cat || 'Todos';
      for (const button of this._dom.queryAll('#category-filters .cat-btn')) button.classList.toggle('active', button === activeBtn);
      this._renderEntries();
    }

    private _setViewMode(mode: 'list' | 'grid'): void {
      this._viewMode = mode;
      const isGrid = mode === 'grid';
      this._dom.toggleHidden('list-view-container', isGrid);
      this._dom.toggleHidden('grid-view-container', !isGrid);
      const listButton = this._dom.byId('btn-view-list');
      const gridButton = this._dom.byId('btn-view-grid');
      listButton?.classList.toggle('active', !isGrid);
      gridButton?.classList.toggle('active', isGrid);
      listButton?.setAttribute('aria-pressed', String(!isGrid));
      gridButton?.setAttribute('aria-pressed', String(isGrid));
      this._persistViewMode(mode);
      if (this._entries.length > 0 || this._listingError) this._renderEntries();
    }

    private _thumbnailKey(entry: DriveEntry): string {
      return `${entry.path}|${entry.thumbnailVersion || `${entry.mtime ?? 0}:${entry.size ?? 0}`}`;
    }

    private _rememberThumbnail(key: string, dataUrl: string | null): void {
      this._thumbnailCache.set(key, dataUrl);
    }

    private _cancelThumbnailRequests(): void {
      for (const request of this._thumbnailRequests.values()) this._ipc.raw.cancelFileThumbnail?.(request.id);
      this._thumbnailRequests.clear();
      this._thumbnailQueue = [];
      this._thumbnailActiveCount = 0;
    }

    private _loadThumbnail(entry: DriveEntry, target: HTMLElement): void {
      const key = this._thumbnailKey(entry);
      if (this._thumbnailCache.has(key)) {
        this._applyThumbnail(target, this._thumbnailCache.get(key) || null);
        return;
      }
      const inFlight = this._thumbnailRequests.get(key);
      if (inFlight) { inFlight.target = target; return; }
      const requestId = `thumb-${++this._thumbnailSequence}-${Date.now()}`;
      const request = { id: requestId, target };
      this._thumbnailRequests.set(key, request);
      if (this._thumbnailActiveCount >= this._maxConcurrentThumbnails) {
        this._thumbnailQueue.push({ key, entry, request });
        return;
      }
      this._startThumbnailRequest(key, entry, request);
    }

    private _startThumbnailRequest(key: string, entry: DriveEntry, request: { id: string; target: HTMLElement }): void {
      this._thumbnailActiveCount += 1;
      void this._ipc.raw.getFileThumbnail(entry.path, request.id).then((envelope) => {
        if (!this._finishThumbnailRequest(key, request)) return;
        const result = envelope?.ok ? envelope.data : null;
        const dataUrl = result && result.found === true && typeof result.dataUrl === 'string' && result.dataUrl.startsWith('data:image/')
          ? result.dataUrl
          : null;
        const responseKey = result?.version ? `${entry.path}|${result.version}` : key;
        this._rememberThumbnail(responseKey, dataUrl);
        this._applyThumbnail(request.target, dataUrl);
      }).catch(() => {
        if (!this._finishThumbnailRequest(key, request)) return;
        // IPC-level failure is transient: do not cache null or the thumbnail
        // would never retry while this entry stays in the LRU cache.
        this._applyThumbnail(request.target, null);
      });
    }

    private _finishThumbnailRequest(key: string, request: { id: string; target: HTMLElement }): boolean {
      if (this._thumbnailRequests.get(key) !== request) return false;
      this._thumbnailRequests.delete(key);
      this._thumbnailActiveCount -= 1;
      this._pumpThumbnailQueue();
      return true;
    }

    private _pumpThumbnailQueue(): void {
      while (this._thumbnailActiveCount < this._maxConcurrentThumbnails && this._thumbnailQueue.length > 0) {
        const next = this._thumbnailQueue.shift() as { key: string; entry: DriveEntry; request: { id: string; target: HTMLElement } };
        if (this._thumbnailRequests.get(next.key) !== next.request) continue;
        this._startThumbnailRequest(next.key, next.entry, next.request);
      }
    }

    private _applyThumbnail(target: HTMLElement, dataUrl: string | null): void {
      if (!target.isConnected || !dataUrl) return;
      const image = document.createElement('img');
      image.className = 'file-grid-thumbnail';
      image.alt = '';
      image.loading = 'lazy';
      image.src = dataUrl;
      image.addEventListener('error', () => image.remove());
      target.replaceChildren(image);
    }

    private _renderListingError(): void {
      const message = this._listingError || 'Não foi possível listar os arquivos.';
      const tableBody = this._dom.byId('file-table-body');
      if (tableBody) {
        tableBody.replaceChildren();
        const row = document.createElement('tr');
        const cell = document.createElement('td');
        cell.className = 'files-empty';
        cell.setAttribute('colspan', '6');
        cell.textContent = message;
        cell.append(this._buildListingRetryButton());
        row.append(cell);
        tableBody.append(row);
      }
      const gridBody = this._dom.byId('file-grid-body');
      if (gridBody) {
        gridBody.replaceChildren();
        const card = document.createElement('div');
        card.className = 'files-empty-card';
        const label = document.createElement('span');
        label.textContent = message;
        card.append(label, this._buildListingRetryButton());
        gridBody.append(card);
      }
    }

    private _buildListingRetryButton(): HTMLButtonElement {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'action-chip sec';
      button.textContent = 'Tentar de novo';
      button.setAttribute('aria-label', 'Tentar listar os arquivos novamente');
      button.addEventListener('click', () => void this.load(this._listingErrorDir));
      return button;
    }

    private _renderEntries(): void {
      if (this._listingError) { this._renderListingError(); return; }
      const visible = this._entries.filter((entry) => {
        const matchesCat = this._category === 'Todos' || resolveFileCategory(entry) === this._category;
        const matchesSearch = !this._filter || entry.name.toLowerCase().includes(this._filter);
        return matchesCat && matchesSearch;
      });
      const callbacks = this._renderCallbacks();
      const sorted = sortDriveEntries(visible, this._sortKey, this._sortDirection);
      this._applySortHeaders();
      const emptyText = this._filter || this._category !== 'Todos' ? 'Nenhum arquivo corresponde ao filtro.' : 'Pasta vazia.';
      const tableBody = this._dom.byId('file-table-body');
      const gridBody = this._dom.byId('file-grid-body');
      if (this._viewMode === 'list' && tableBody) renderFileTableRows(tableBody, sorted, emptyText, callbacks);
      if (this._viewMode === 'grid' && gridBody) renderFileGridCards(gridBody, sorted, callbacks);
    }

    private _toggleSelect(entryPath: string, checked: boolean): void {
      if (checked) this._selectedPaths.add(entryPath);
      if (!checked) this._selectedPaths.delete(entryPath);
      this._syncSelectionBar();
    }

    private _clearSelection(): void { this._selectedPaths.clear(); this._syncSelectionBar(); this._renderEntries(); }

    private _syncSelectionBar(): void {
      const count = this._selectedPaths.size;
      this._dom.toggleHidden('files-selection-bar', count === 0);
      this._dom.setText('files-selection-count', `${count} selecionado${count === 1 ? '' : 's'}`);
      this._dom.toggleHidden('btn-open-drive-sync-selected', count === 0 || !this._supportsDriveSync());
      this._dom.setText('btn-open-drive-sync-selected', `Sincronizar selecionados (${count})`);
    }

    private async _copySelectedPaths(): Promise<void> {
      const list = Array.from(this._selectedPaths).map((item) => formatFilesDisplayPath(this._lastState, item));
      await this._copyText(list.join('\n'));
    }

    private async _pinSelectedItems(): Promise<void> {
      const byPath = new Map(this._entries.map((entry) => [entry.path, entry]));
      let pinned = 0;
      for (const p of this._selectedPaths) {
        const entry = byPath.get(p);
        if (!entry) continue;
        await this._executeContextAction(entry, 'pin');
        pinned += 1;
      }
      this._showFileToast(`${pinned} item(ns) marcado(s) para cache offline.`);
    }

    private _openContextMenu(event: Event, entry: DriveEntry, fromContextMenu: boolean): void {
      event.preventDefault();
      event.stopPropagation();
      const menu = this._dom.byId('file-context-menu');
      if (!menu) return;
      this._contextMenuTrigger = fromContextMenu ? null : ((event as MouseEvent).currentTarget as HTMLElement | null);
      populateAndShowContextMenu(menu, entry, event as MouseEvent, fromContextMenu, {
        state: this._lastState,
        onNavigate: (dir) => void this.load(dir),
        onExecuteAction: (target, action) => void this._executeContextAction(target, action),
        onCopyText: (value) => void this._copyText(value),
        onClose: () => this._closeContextMenu(),
      });
    }

    private _closeContextMenu(): void {
      const menu = this._dom.byId('file-context-menu');
      menu?.classList.add('hidden');
      for (const button of this._dom.queryAll('[data-row-menu-btn]')) button.setAttribute('aria-expanded', 'false');
      const trigger = this._contextMenuTrigger;
      this._contextMenuTrigger = null;
      const active = document.activeElement;
      if (trigger && menu && active && menu.contains(active) && trigger.isConnected) trigger.focus();
    }

    private async _executeContextAction(entry: DriveEntry, action: string): Promise<void> {
      const inFlight = this._contextActionsInFlight || (this._contextActionsInFlight = new Set<string>());
      if (inFlight.has(entry.path)) return;
      inFlight.add(entry.path);
      try {
        await this._executeContextActionCore(entry, action);
      } finally {
        inFlight.delete(entry.path);
      }
    }

    private async _executeContextActionCore(entry: DriveEntry, action: string): Promise<void> {
      if (action === 'deleteItem') {
        const prompt = entry.type === 'dir'
          ? `Excluir a pasta "${entry.name}" e todos os seus descendentes do cofre? Esta ação não pode ser desfeita.`
          : `Excluir o arquivo "${entry.name}" do cofre? Esta ação não pode ser desfeita.`;
        if (typeof window.confirm !== 'function' || !window.confirm(prompt)) return;
      }
      this._toast.show(action === 'syncFolder'
        ? `Sincronização em andamento para ${entry.name}...`
        : `Executando ${action} em ${entry.name}...`, false);
      const payload = { action, path: entry.path, type: entry.type, name: entry.name };
      const presentResult = (raw: unknown): void => {
        const envelope = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
        const data = envelope.data && typeof envelope.data === 'object'
          ? envelope.data as Record<string, unknown>
          : envelope;
        const directions = Array.isArray(data.directions) ? data.directions : [];
        const partialSync = action === 'syncFolder' && directions.some((item) => item && typeof item === 'object'
          && ((item as Record<string, unknown>).state !== 'completed'
            || Number((item as Record<string, unknown>).conflicts) > 0
            || Number((item as Record<string, unknown>).errors) > 0));
        const skippedCount = Number(data.skippedCount) || 0;
        const failedCount = Number(data.failedCount) || 0;
        const conflicts = Number(data.conflicts) || 0;
        const hasPartial = partialSync || skippedCount > 0 || failedCount > 0 || conflicts > 0
          || (Array.isArray(data.errors) && data.errors.length > 0);
        if (envelope.ok === false || data.ok === false || hasPartial) {
          if (typeof envelope.error === 'string') { this._toast.show(envelope.error, true); return; }
          const message = partialSync
            ? `Sincronização de ${entry.name} terminou com pendências. Verifique conflitos e falhas.`
            : hasPartial
              ? `Ação ${action} em ${entry.name} terminou com pendências: ${skippedCount} ignorados, ${failedCount} falhas, ${conflicts} conflitos.`
              : `Não foi possível concluir a ação em ${entry.name}.`;
          this._toast.show(message, true);
          return;
        }
        const message = typeof data.message === 'string'
          ? data.message
          : action === 'syncFolder'
            ? Array.isArray(data.directions)
              ? `Sincronização de ${entry.name} concluída.`
              : `Sincronização solicitada para ${entry.name}.`
            : action === 'verifyHash'
              ? `Integridade SHA-256 verificada para ${entry.name}.`
              : action === 'deleteItem'
                ? `Item ${entry.name} excluído do cofre.`
                : `Ação ${action} aplicada em ${entry.name}.`;
        this._showFileToast(message);
        if (action === 'deleteItem') void this.load(this._currentDir);
      };
      const extraBridge = window.televault?.fileContextAction;
      if (extraBridge) {
        try {
          presentResult(await extraBridge(payload));
        } catch {
          this._toast.show(`Não foi possível aplicar a ação em ${entry.name}.`, true);
        }
        return;
      }
      if (this._ipc.raw.fileContextAction) {
        try {
          const result = await this._ipc.call<unknown>(null, 'fileContextAction', payload);
          if (result !== null) presentResult(result);
        } catch {
          this._toast.show(`Não foi possível aplicar a ação em ${entry.name}.`, true);
        }
        return;
      }
      if (action === 'openInExplorer') {
        this._toast.show('Abertura no Explorador indisponível nesta integração.', true);
        return;
      }
      if (action === 'syncFolder') {
        this._toast.show('Sincronização por pasta indisponível nesta integração; nenhuma sincronização global foi iniciada.', true);
        return;
      }
      if (action === 'verifyHash') {
        this._toast.show('Verificação de hash por item indisponível nesta integração.', true);
        return;
      }
      this._toast.show('Ação indisponível nesta integração.', true);
    }

    private _openUploadModal(): void {
      this._syncUploadDestinations();
      this._renderUploadQueue();
      this._dom.byId('upload-drop-modal')?.classList.remove('hidden');
      this._dom.byId('btn-close-upload-modal')?.focus();
    }

    private _closeUploadModal(): void {
      const modal = this._dom.byId('upload-drop-modal');
      const wasVisible = !!modal && !modal.classList.contains('hidden');
      modal?.classList.add('hidden');
      if (wasVisible) this._dom.byId('btn-open-upload')?.focus();
    }

    // Custom-div modal has no UA trap: cycle Tab at the edges of its own
    // focusable controls so focus cannot escape to the page behind it.
    private _onUploadModalKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Tab') return;
      const modal = this._dom.byId('upload-drop-modal');
      if (!modal) return;
      const focusables = [...modal.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]')]
        .filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
      if (!focusables.length) return;
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && active === focusables[0]) {
        event.preventDefault();
        focusables[focusables.length - 1].focus();
      } else if (!event.shiftKey && active === focusables[focusables.length - 1]) {
        event.preventDefault();
        focusables[0].focus();
      }
    }
    private _syncUploadDestinations(): void {
      const destination = formatFilesLabelPath(this._lastState, this._currentDir);
      for (const destElement of this._dom.queryAll('[data-drop-dest]')) destElement.textContent = destination;
    }

    private _resolveLocalPath(file: File): string {
      const api = this._ipc.raw as TeleVaultRendererApi | undefined;
      if (api && typeof api.getPathForFile === 'function') {
        const resolved = api.getPathForFile(file);
        if (resolved) return resolved;
      }
      return (file as File & { path?: string }).path || '';
    }

    private _queueDropItems(transfer: DataTransfer | null): void {
      if (!transfer?.files) return;
      for (const file of Array.from(transfer.files)) {
        this._pendingUploads.push({
          name: file.name, isFolder: false, sizeLabel: Formatters.bytes(file.size),
          category: 'Arquivo', localPath: this._resolveLocalPath(file), relativePath: file.webkitRelativePath || file.name,
        });
      }
      this._renderUploadQueue();
      this._openUploadModal();
    }

    private _onFilesPicked(input: HTMLInputElement): void {
      for (const file of Array.from(input.files || [])) {
        this._pendingUploads.push({
          name: file.name, isFolder: false, sizeLabel: Formatters.bytes(file.size),
          category: 'Arquivo', localPath: this._resolveLocalPath(file), relativePath: file.webkitRelativePath || file.name,
        });
      }
      input.value = '';
      this._renderUploadQueue();
    }

    private _onFolderPicked(input: HTMLInputElement): void {
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      this._queueFolderUpload(files, false);
      input.value = '';
    }

    private _queueFolderUpload(files: File[], stripFolderPrefix: boolean): void {
      const folderName = (files[0].webkitRelativePath || files[0].name).split('/')[0] || 'Nova_Pasta';
      const totalBytes = files.reduce((accumulatedBytes, file) => accumulatedBytes + (file.size || 0), 0);
      const mapped = files
        .map((file) => {
          const fullRelative = file.webkitRelativePath || `${folderName}/${file.name}`;
          const relativePath = stripFolderPrefix ? fullRelative.split('/').slice(1).join('/') || file.name : fullRelative;
          return { localPath: this._resolveLocalPath(file), relativePath };
        })
        .filter((entry) => Boolean(entry.localPath));
      this._pendingUploads.push({ name: folderName, isFolder: true, sizeLabel: Formatters.bytes(totalBytes), itemCount: `${files.length} itens`, category: 'Pastas', files: mapped });
      this._renderUploadQueue();
    }


    private _renderUploadQueue(): void {
      const list = this._dom.byId('upload-queue-list');
      const empty = this._dom.byId('upload-queue-empty');
      const startButton = this._dom.byId<HTMLButtonElement>('btn-start-upload');
      if (!list || !empty || !startButton) return;
      const hasItems = this._pendingUploads.length > 0;
      empty.classList.toggle('hidden', hasItems);
      list.classList.toggle('hidden', !hasItems);
      startButton.disabled = !hasItems;
      list.replaceChildren();
      this._pendingUploads.forEach((item, index) => list.append(buildUploadQueueRowEl(item, () => {
        this._pendingUploads.splice(index, 1);
        this._renderUploadQueue();
      })));
    }

    private async _commitQueuedUploads(): Promise<void> {
      if (this._pendingUploads.length === 0) return;
      const items = flattenPendingFileUploads(this._currentDir, this._pendingUploads);
      if (items.length === 0) { this._toast.show('Não foi possível localizar os arquivos selecionados no disco.', true); return; }
      const startButton = this._dom.byId<HTMLButtonElement>('btn-start-upload');
      const result = await this._ipc.call<UploadQueueResult>(startButton, 'uploadArquivos', items);
      if (!result) return;
      // Logs2 A1: falha parcial/total exibe a causa-raiz (errors[0]) em vez
      // do toast genérico — e mantém os itens pendentes p/ nova tentativa.
      const failedCount = Array.isArray(result.failed) ? result.failed.length : 0;
      if (result.ok === false || failedCount > 0) {
        const cause = (Array.isArray(result.errors) && result.errors[0]) || 'Falha no envio.';
        const uploadedDone = Number(result.uploaded) || 0;
        this._toast.show(uploadedDone > 0
          ? `${uploadedDone} enviado(s); ${failedCount} item(ns) mantido(s) na fila para nova tentativa: ${cause}`
          : `Envio não concluído; ${failedCount} item(ns) mantido(s) na fila: ${cause}`, true);
        this._pendingUploads = retainFailedUploadItems(this._currentDir, this._pendingUploads, Array.isArray(result.failed) ? result.failed : []);
        this._renderUploadQueue();
        if (uploadedDone > 0) await this.load(this._currentDir);
        return;
      }
      this._pendingUploads = [];
      this._renderUploadQueue();
      this._closeUploadModal();
      const uploaded = Number(result.uploaded) || items.length;
      this._showFileToast(`${uploaded} ${uploaded === 1 ? 'arquivo enviado' : 'arquivos enviados'} com criptografia.`);
      await this.load(this._currentDir);
    }

    private _showFileToast(message: string): void {
      const toastElement = this._dom.byId('file-action-toast');
      if (!toastElement) { this._toast.show(message); return; }
      const textElement = this._dom.query('[data-toast-text]', toastElement);
      if (textElement) textElement.textContent = message;
      toastElement.classList.remove('hidden');
      if (this._toastTimer) clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => toastElement.classList.add('hidden'), 2600);
    }

    private async _copyText(value: string): Promise<void> {
      try { await navigator.clipboard.writeText(value); this._showFileToast(`Caminho copiado: ${value}`); }
      catch { this._showFileToast('Não foi possível copiar o caminho.'); }
    }

    private async _openInExplorer(): Promise<void> {
      if (!(await this._ipc.call<{ ok: boolean }>(null, 'abrirUnidade'))) this._toast.show('A unidade não está montada.', true);
    }

    private async _openFile(path: string): Promise<void> {
      if (!(await this._ipc.call<{ ok: boolean }>(null, 'openDriveFile', path))) this._toast.show('Não foi possível abrir o arquivo.', true);
    }
  }
}
