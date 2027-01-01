// TypeScript (Browser), renderer/modules/local-roots-view.ts, TeleVault Renderer
// Manages local Windows folders and full drives synced to /Computadores/<hostname>/<nome>.
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  const DRIVE_TYPE_LABELS: Record<TeleVaultLocalRoots.DriveType, string> = {
    fixed: 'Disco fixo',
    removable: 'Removível',
    network: 'Rede',
    unknown: 'Desconhecido',
  };

  const ROOT_STATE_LABELS: Record<TeleVaultLocalRoots.RootState, string> = {
    idle: 'Em dia',
    scanning: 'Analisando',
    syncing: 'Sincronizando',
    paused: 'Pausado',
    disconnected: 'Desconectado',
    error: 'Erro',
  };

  export class LocalRootsView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _roots: TeleVaultLocalRoots.RootStatus[] = [];
    private _drives: TeleVaultLocalRoots.DriveInfo[] = [];
    private _loaded = false;
    private _loading = false;
    private _lastCheckedAt = 0;
    private _selectedPath = '';
    private _addMode: 'folder' | 'drive' = 'folder';
    private _preview: TeleVaultLocalRoots.RootPreview | null = null;
    private _previewTimer: ReturnType<typeof setTimeout> | null = null;
    private _previewSeq = 0;
    private _pendingRemove: TeleVaultLocalRoots.RootStatus | null = null;
    private _addOpener: HTMLElement | null = null;
    private _removeOpener: HTMLElement | null = null;
    private _busy = false;
    private _screenActive = false;
    private _pollTimer: ReturnType<typeof setInterval> | null = null;
    private readonly _pollIntervalMs = 5000;

    constructor({ dom, ipc, toast }: SimpleViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
    }

    bind(): void {
      this._bindCardActions();
      this._bindAddDialog();
      this._bindRemoveDialog();
      this._bindPollingLifecycle();
    }

    setScreenActive(active: boolean): void {
      this._screenActive = active;
      this._syncPolling();
    }

    ensureLoaded(): void {
      this._screenActive = true;
      if (!this._loaded && !this._loading) {
        void this.load();
        return;
      }
      this._syncPolling();
    }

    async load(): Promise<void> {
      if (this._loading) return;
      this._loading = true;
      try {
        const list = await this._ipc.call<TeleVaultLocalRoots.RootStatus[]>(null, 'listLocalRoots');
        if (!list) return;
        this._loaded = true;
        this._roots = list;
        this._lastCheckedAt = Date.now();
        this._renderRoots();
      } finally {
        this._loading = false;
        this._syncPolling();
      }
    }

    private _bindPollingLifecycle(): void {
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => this._syncPolling());
      }
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('beforeunload', () => this._stopPolling());
      }
    }

    private _shouldPoll(): boolean {
      return this._screenActive && !document.hidden && this._roots.length > 0;
    }

    private _syncPolling(): void {
      if (!this._shouldPoll()) {
        this._stopPolling();
        return;
      }
      if (this._pollTimer) return;
      this._pollTimer = setInterval(() => {
        if (!this._shouldPoll() || this._busy) {
          this._stopPollingIfIdle();
          return;
        }
        void this.load();
      }, this._pollIntervalMs);
    }

    private _stopPollingIfIdle(): void {
      if (this._shouldPoll()) return;
      this._stopPolling();
    }

    private _stopPolling(): void {
      if (!this._pollTimer) return;
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }

    private _bindCardActions(): void {
      const btnFolder = this._dom.byId('btnAddLocalFolder');
      const btnDrive = this._dom.byId('btnAddLocalDrive');
      btnFolder?.addEventListener('click', () => { void this._startAddFolder(btnFolder); });
      btnDrive?.addEventListener('click', () => { void this._startAddDrive(btnDrive); });
    }

    private _bindAddDialog(): void {
      const dialog = this._dom.byId<HTMLDialogElement>('local-root-add-dialog');
      if (!dialog) return;
      this._dom.byId('btnCloseLocalRootAdd')?.addEventListener('click', () => this._closeAddDialog());
      this._dom.byId('btnCancelLocalRootAdd')?.addEventListener('click', () => this._closeAddDialog());
      this._dom.byId('btnConfirmLocalRootAdd')?.addEventListener('click', () => { void this._confirmAddRoot(); });
      this._dom.byId('inpLocalRootDisplayName')?.addEventListener('input', () => this._schedulePreview());
      this._dom.byId('radioLocalRootBackup')?.addEventListener('change', () => this._schedulePreview());
      this._dom.byId('radioLocalRootMirror')?.addEventListener('change', () => this._schedulePreview());
      this._dom.byId('chkIgnoreDevArtifacts')?.addEventListener('change', () => this._schedulePreview());
      dialog.addEventListener('cancel', (event) => this._guardDialogCancel(event));
      dialog.addEventListener('close', () => this._restoreFocus(this._addOpener));
    }

    private _bindRemoveDialog(): void {
      const dialog = this._dom.byId<HTMLDialogElement>('local-root-remove-dialog');
      if (!dialog) return;
      this._dom.byId('btnCloseLocalRootRemove')?.addEventListener('click', () => this._closeRemoveDialog());
      this._dom.byId('btnCancelLocalRootRemove')?.addEventListener('click', () => this._closeRemoveDialog());
      this._dom.byId('btnConfirmLocalRootRemove')?.addEventListener('click', () => { void this._confirmRemoveRoot(); });
      this._dom.byId('radioRemoveKeepRemote')?.addEventListener('change', () => this._updateRemoveWarning());
      this._dom.byId('radioRemoveDeleteRemote')?.addEventListener('change', () => this._updateRemoveWarning());
      dialog.addEventListener('cancel', (event) => this._guardDialogCancel(event));
      dialog.addEventListener('close', () => this._onRemoveDialogClosed());
    }

    private _guardDialogCancel(event: Event): void {
      if (!this._busy) return;
      event.preventDefault();
      this._announce('Aguarde a operação atual terminar antes de fechar.');
    }

    private _restoreFocus(target: HTMLElement | null): void {
      if (target && document.body.contains(target)) {
        target.focus();
        return;
      }
      this._dom.byId('btnAddLocalFolder')?.focus();
    }

    private async _startAddFolder(opener: HTMLElement): Promise<void> {
      const picked = await this._ipc.call<TeleVaultLocalRoots.PickFolderResult>(opener, 'pickLocalFolder');
      if (!picked || picked.canceled || !picked.path) return;
      this._addOpener = opener;
      this._addMode = 'folder';
      this._selectedPath = picked.path;
      this._openAddDialog();
    }

    private async _startAddDrive(opener: HTMLElement): Promise<void> {
      const drives = await this._ipc.call<TeleVaultLocalRoots.DriveInfo[]>(opener, 'listLocalDrives');
      if (!drives) return;
      this._addOpener = opener;
      this._addMode = 'drive';
      this._drives = drives;
      this._selectedPath = '';
      this._renderDriveChoices();
      this._openAddDialog();
    }

    private _openAddDialog(): void {
      const dialog = this._dom.byId<HTMLDialogElement>('local-root-add-dialog');
      if (!dialog) return;
      this._resetAddDialog();
      if (!dialog.open) dialog.showModal();
      this._focusAddDialogInitial();
      if (this._selectedPath) void this._refreshPreview();
    }

    private _resetAddDialog(): void {
      this._preview = null;
      const isDriveMode = this._addMode === 'drive';
      this._dom.setText('local-root-add-title', isDriveMode ? 'Adicionar drive inteiro' : 'Adicionar pasta local');
      this._dom.toggleHidden('localRootDrivePickerSection', !isDriveMode);
      this._dom.toggleHidden('localRootSelectedPathRow', isDriveMode);
      const pathInput = this._dom.byId<HTMLInputElement>('inpLocalRootPath');
      if (pathInput) pathInput.value = this._selectedPath;
      const nameInput = this._dom.byId<HTMLInputElement>('inpLocalRootDisplayName');
      if (nameInput) nameInput.value = '';
      const backupRadio = this._dom.byId<HTMLInputElement>('radioLocalRootBackup');
      if (backupRadio) backupRadio.checked = true;
      const ignoreDevCheckbox = this._dom.byId<HTMLInputElement>('chkIgnoreDevArtifacts');
      if (ignoreDevCheckbox) ignoreDevCheckbox.checked = true;
      this._renderPreview(null);
      this._setAddConfirmEnabled(false);
    }

    private _focusAddDialogInitial(): void {
      if (this._addMode === 'drive') {
        const firstDrive = this._dom.query('#localRootDriveList input[type="radio"]');
        if (firstDrive) { firstDrive.focus(); return; }
      }
      this._dom.byId('inpLocalRootDisplayName')?.focus();
    }

    private _closeAddDialog(): void {
      if (this._busy) return;
      if (this._previewTimer) clearTimeout(this._previewTimer);
      this._dom.byId<HTMLDialogElement>('local-root-add-dialog')?.close();
    }

    private _renderDriveChoices(): void {
      const container = this._dom.byId('localRootDriveList');
      if (!container) return;
      if (!this._drives.length) {
        container.replaceChildren(this._emptyText('Nenhum volume encontrado neste computador.'));
        return;
      }
      const rows = this._drives.map((drive, index) => this._buildDriveOption(drive, index));
      container.replaceChildren(...rows);
    }

    private _buildDriveOption(drive: TeleVaultLocalRoots.DriveInfo, index: number): HTMLLabelElement {
      const label = document.createElement('label');
      label.className = drive.isSystemDrive ? 'local-drive-option is-system' : 'local-drive-option';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'localRootDriveChoice';
      radio.id = `localDriveChoice-${index}`;
      radio.value = drive.rootPath;
      radio.addEventListener('change', () => this._selectDrive(drive));
      const info = this._buildDriveMeta(drive);
      label.append(radio, info);
      return label;
    }

    private _buildDriveMeta(drive: TeleVaultLocalRoots.DriveInfo): HTMLDivElement {
      const wrap = document.createElement('div');
      wrap.className = 'local-drive-meta';
      const top = document.createElement('div');
      top.className = 'local-drive-top';
      const title = document.createElement('b');
      title.textContent = drive.label ? `${drive.rootPath} (${drive.label})` : drive.rootPath;
      top.append(title);
      if (drive.isSystemDrive) top.append(this._makeBadge('SISTEMA', 'local-badge-warn'));
      top.append(this._makeBadge(DRIVE_TYPE_LABELS[drive.driveType], 'local-badge-muted'));
      const space = document.createElement('small');
      space.className = 'mono-xs text-muted';
      space.textContent = `${Formatters.bytes(drive.freeBytes)} livres de ${Formatters.bytes(drive.totalBytes)}`;
      wrap.append(top, space);
      return wrap;
    }

    private _selectDrive(drive: TeleVaultLocalRoots.DriveInfo): void {
      this._selectedPath = drive.rootPath;
      const pathInput = this._dom.byId<HTMLInputElement>('inpLocalRootPath');
      if (pathInput) pathInput.value = drive.rootPath;
      const nameInput = this._dom.byId<HTMLInputElement>('inpLocalRootDisplayName');
      if (nameInput && !nameInput.value.trim()) nameInput.value = `Disco-${drive.letter}`;
      void this._refreshPreview();
    }

    private _selectedSyncMode(): TeleVaultLocalRoots.RootMode {
      const mirror = this._dom.byId<HTMLInputElement>('radioLocalRootMirror');
      return mirror && mirror.checked ? 'mirror' : 'backup';
    }

    private _shouldIgnoreDevArtifacts(): boolean {
      const checkbox = this._dom.byId<HTMLInputElement>('chkIgnoreDevArtifacts');
      return checkbox ? checkbox.checked : false;
    }

    private _schedulePreview(): void {
      if (!this._selectedPath) return;
      if (this._previewTimer) clearTimeout(this._previewTimer);
      this._previewTimer = setTimeout(() => { void this._refreshPreview(); }, 180);
    }

    private async _refreshPreview(): Promise<void> {
      if (!this._selectedPath) return;
      const seq = ++this._previewSeq;
      const displayName = this._dom.byId<HTMLInputElement>('inpLocalRootDisplayName')?.value.trim() || undefined;
      const payload: TeleVaultLocalRoots.PreviewInput = {
        localPath: this._selectedPath,
        mode: this._selectedSyncMode(),
        displayName,
        ignoreDevArtifacts: this._shouldIgnoreDevArtifacts(),
      };
      const preview = await this._ipc.call<TeleVaultLocalRoots.RootPreview>(null, 'previewLocalRoot', payload);
      if (seq !== this._previewSeq) return;
      this._preview = preview;
      this._applySuggestedName(preview);
      this._renderPreview(preview);
    }

    private _applySuggestedName(preview: TeleVaultLocalRoots.RootPreview | null): void {
      if (!preview) return;
      const nameInput = this._dom.byId<HTMLInputElement>('inpLocalRootDisplayName');
      if (!nameInput || nameInput.value.trim()) return;
      nameInput.value = preview.suggestedName;
    }

    private _renderPreview(preview: TeleVaultLocalRoots.RootPreview | null): void {
      this._dom.toggleHidden('localRootPreviewBox', !preview);
      if (!preview) {
        this._dom.setText('localRootRemotePathPreview', '—');
        this._dom.toggleHidden('localRootSystemAlert', true);
        this._dom.toggleHidden('localRootOverlapError', true);
        this._dom.toggleHidden('localRootWarnings', true);
        this._setAddConfirmEnabled(false);
        return;
      }
      this._dom.setText('localRootRemotePathPreview', preview.remotePath);
      this._renderSystemAlert(preview.isSystemDrive);
      this._renderOverlapError(preview.overlapWith);
      this._renderWarnings(preview.warnings || []);
      this._renderExclusions(preview.exclusions || []);
      this._setAddConfirmEnabled(!preview.overlapWith);
    }

    private _renderSystemAlert(isSystemDrive: boolean): void {
      this._dom.toggleHidden('localRootSystemAlert', !isSystemDrive);
      if (!isSystemDrive) return;
      this._dom.setText(
        'localRootSystemAlert',
        'Drive de sistema detectado (C:\\): arquivos protegidos do Windows, pagefile e o próprio cache do TeleVault são excluídos automaticamente para evitar loops e travamentos.',
      );
    }

    private _renderOverlapError(overlapWith?: string): void {
      this._dom.toggleHidden('localRootOverlapError', !overlapWith);
      if (!overlapWith) return;
      this._dom.setText(
        'localRootOverlapError',
        `Conflito de sobreposição com a raiz já configurada: ${overlapWith}. Escolha outra pasta ou remova a raiz existente.`,
      );
    }

    private _renderWarnings(warnings: string[]): void {
      const list = this._dom.byId('localRootWarnings');
      if (!list) return;
      this._dom.toggleHidden('localRootWarnings', !warnings.length);
      const items = warnings.map((warning) => this._makeListItem(warning));
      list.replaceChildren(...items);
    }

    private _renderExclusions(exclusions: string[]): void {
      const list = this._dom.byId('localRootExclusionsList');
      if (!list) return;
      this._dom.setText('localRootExclusionsSummary', `Exclusões técnicas aplicadas (${exclusions.length})`);
      const items = exclusions.length
        ? exclusions.map((pattern) => this._makeCodeListItem(pattern))
        : [this._makeListItem('Nenhuma exclusão técnica necessária para este caminho.')];
      list.replaceChildren(...items);
    }

    private _setAddConfirmEnabled(enabled: boolean): void {
      const btn = this._dom.byId<HTMLButtonElement>('btnConfirmLocalRootAdd');
      if (btn) btn.disabled = !enabled || this._busy;
    }

    private async _confirmAddRoot(): Promise<void> {
      if (!this._selectedPath || !this._preview || this._preview.overlapWith || this._busy) return;
      const btn = this._dom.byId<HTMLButtonElement>('btnConfirmLocalRootAdd');
      const displayName = this._dom.byId<HTMLInputElement>('inpLocalRootDisplayName')?.value.trim() || this._preview.suggestedName;
      const payload: TeleVaultLocalRoots.AddRootInput = {
        localPath: this._selectedPath,
        displayName,
        mode: this._selectedSyncMode(),
        ignoreDevArtifacts: this._shouldIgnoreDevArtifacts(),
      };
      this._busy = true;
      let created: TeleVaultLocalRoots.RootStatus | null = null;
      try {
        created = await this._ipc.call<TeleVaultLocalRoots.RootStatus>(btn, 'addLocalRoot', payload);
      } finally {
        this._busy = false;
      }
      if (!created) {
        this._announce(`Não foi possível adicionar ${displayName}.`);
        return;
      }
      this._upsertRoot(created);
      this._syncPolling();
      this._closeAddDialog();
      this._toast.show(`Adicionado: ${created.displayName} → ${created.remotePath}`);
      this._announce(`Pasta ou drive ${created.displayName} adicionado.`);
    }

    private _upsertRoot(item: TeleVaultLocalRoots.RootStatus): void {
      const existingIndex = this._roots.findIndex((root) => root.id === item.id);
      if (existingIndex >= 0) {
        this._roots[existingIndex] = item;
        this._renderRoots();
        return;
      }
      this._roots.push(item);
      this._renderRoots();
    }

    private _renderRoots(): void {
      const list = this._dom.byId('localRootsList');
      if (!list) return;
      const count = this._roots.length;
      const suffix = count === 1 ? 'local configurado' : 'locais configurados';
      this._dom.setText('localRootsCount', `${count} ${suffix}`);
      this._updateFooterMetadata();
      if (!count) {
        list.replaceChildren(this._emptyText('Nenhuma pasta ou drive adicionado. Use "Adicionar pasta" ou "Adicionar drive" para sincronizar com /Computadores/<hostname>/<nome>.'));
        return;
      }
      const rows = this._roots.map((root) => this._buildRootRow(root));
      list.replaceChildren(...rows);
    }

    private _updateFooterMetadata(): void {
      if (this._lastCheckedAt) {
        this._dom.setText('localRootsLastCheck', `Última verificação: ${Formatters.shortDate(this._lastCheckedAt)}`);
      }
      const sample = this._roots[0];
      if (!sample || !sample.remotePath) return;
      const parts = sample.remotePath.split('/').filter(Boolean);
      if (parts.length >= 2) this._dom.setText('localRootsHostPrefix', `/${parts[0]}/${parts[1]}`);
    }

    private _buildRootRow(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const row = document.createElement('div');
      row.className = 'local-root-row';
      row.dataset.rootId = root.id;
      const lead = document.createElement('div');
      lead.className = 'local-root-lead';
      lead.append(this._buildLeadingIcon(root), this._buildRootMain(root));
      const trailing = document.createElement('div');
      trailing.className = 'local-root-trailing';
      trailing.append(this._buildStatusIndicator(root), this._buildRootActions(root));
      row.append(lead, trailing);
      return row;
    }

    private _buildLeadingIcon(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const box = document.createElement('div');
      box.className = `local-root-icon ${this._resolveIconTone(root)}`;
      box.append(this._resolveLeadingSvg(root));
      return box;
    }

    private _resolveIconTone(root: TeleVaultLocalRoots.RootStatus): string {
      if (root.state === 'disconnected' || root.state === 'error') return 'icon-alert';
      if (root.state === 'paused') return 'icon-paused';
      if (root.isDrive) return 'icon-drive';
      return 'icon-active';
    }

    private _resolveLeadingSvg(root: TeleVaultLocalRoots.RootStatus): SVGElement {
      if (root.state === 'disconnected' && root.isDrive) {
        return Icons.createSvg([
          ['circle', { cx: '12', cy: '18', r: '2' }],
          ['path', { d: 'M12 16V4' }],
          ['path', { d: 'M9 7l3-3 3 3' }],
          ['path', { d: 'M7 11v2a5 5 0 0 0 5 5' }],
          ['path', { d: 'M17 10v3a5 5 0 0 1-5 5' }],
        ], 'ico-18');
      }
      if (root.isDrive) {
        return Icons.createSvg([
          ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }],
          ['path', { d: 'M3 14h18' }],
          ['circle', { cx: '17', cy: '17', r: '1' }],
        ], 'ico-18');
      }
      return Icons.createSvg([
        ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
      ], 'ico-18');
    }

    private _buildRootMain(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const main = document.createElement('div');
      main.className = 'local-root-main';
      main.append(this._buildRootPaths(root), this._buildRootChips(root));
      if (root.error) main.append(this._buildRootError(root.error));
      return main;
    }

    private _buildRootPaths(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const wrap = document.createElement('div');
      wrap.className = 'local-root-paths';
      const localEl = document.createElement('b');
      localEl.className = 'local-root-title';
      localEl.textContent = root.localPath;
      const arrow = Icons.createSvg([
        ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
        ['polyline', { points: '13 6 19 12 13 18' }],
      ], 'local-root-arrow');
      const remoteEl = document.createElement('span');
      remoteEl.className = 'local-root-remote';
      remoteEl.textContent = root.remotePath;
      wrap.append(localEl, arrow, remoteEl);
      return wrap;
    }

    private _buildRootChips(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const chips = document.createElement('div');
      chips.className = 'local-root-chips';
      chips.append(this._buildModeToggleButton(root));
      if (root.isSystemDrive) chips.append(this._makeBadge('SISTEMA', 'local-badge-warn'));
      return chips;
    }

    private _buildModeToggleButton(root: TeleVaultLocalRoots.RootStatus): HTMLButtonElement {
      const isMirror = root.mode === 'mirror';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = isMirror ? 'local-mode-badge mode-mirror' : 'local-mode-badge mode-backup';
      button.textContent = isMirror ? 'ESPELHO' : 'BACKUP';
      const nextLabel = isMirror ? 'Backup (unidirecional)' : 'Espelho (bidirecional)';
      button.title = `Alternar modo para ${nextLabel}`;
      button.setAttribute('aria-label', `Alternar modo de ${root.displayName} para ${nextLabel}`);
      button.addEventListener('click', () => { void this._toggleMode(button, root); });
      return button;
    }

    private _buildStatusIndicator(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const wrap = document.createElement('div');
      wrap.className = `local-root-status state-${root.state}`;
      const label = ROOT_STATE_LABELS[root.state] || root.state;
      const suffix = root.pendingCount > 0 ? ` (${root.pendingCount} pendente${root.pendingCount === 1 ? '' : 's'})` : '';
      const text = document.createElement('span');
      text.textContent = `${label}${suffix}`;
      wrap.append(this._resolveStatusSvg(root.state), text);
      return wrap;
    }

    private _resolveStatusSvg(state: TeleVaultLocalRoots.RootState): SVGElement {
      if (state === 'scanning' || state === 'syncing') {
        return Icons.createSvg([
          ['path', { d: 'M21 12a9 9 0 0 0-15.5-6.3L3 8' }],
          ['path', { d: 'M3 3v5h5' }],
          ['path', { d: 'M3 12a9 9 0 0 0 15.5 6.3L21 16' }],
          ['path', { d: 'M16 16h5v5' }],
        ], 'ico-16');
      }
      if (state === 'idle') {
        return Icons.createSvg([
          ['circle', { cx: '12', cy: '12', r: '9' }],
          ['polyline', { points: '9 12 11 14 15 10' }],
        ], 'ico-16');
      }
      if (state === 'paused') {
        return Icons.createSvg([
          ['circle', { cx: '12', cy: '12', r: '9' }],
          ['line', { x1: '10', y1: '9', x2: '10', y2: '15' }],
          ['line', { x1: '14', y1: '9', x2: '14', y2: '15' }],
        ], 'ico-16');
      }
      return Icons.createSvg([
        ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
        ['line', { x1: '12', y1: '9', x2: '12', y2: '13' }],
        ['line', { x1: '12', y1: '17', x2: '12.01', y2: '17' }],
      ], 'ico-16');
    }

    private _buildRootError(message: string): HTMLParagraphElement {
      const err = document.createElement('p');
      err.className = 'error-inline local-root-error';
      err.setAttribute('role', 'alert');
      err.textContent = message;
      return err;
    }

    private _buildRootActions(root: TeleVaultLocalRoots.RootStatus): HTMLDivElement {
      const actions = document.createElement('div');
      actions.className = 'local-root-actions';
      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'sec local-root-btn';
      pauseBtn.textContent = root.paused ? 'Retomar' : 'Pausar';
      pauseBtn.setAttribute('aria-label', `${root.paused ? 'Retomar' : 'Pausar'} sincronização de ${root.displayName}`);
      pauseBtn.addEventListener('click', () => { void this._togglePaused(pauseBtn, root); });
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'local-root-remove-btn';
      removeBtn.textContent = 'Remover';
      removeBtn.title = `Remover ${root.displayName}`;
      removeBtn.setAttribute('aria-label', `Remover ${root.displayName}`);
      removeBtn.addEventListener('click', () => this._openRemoveDialog(root, removeBtn));
      actions.append(pauseBtn, removeBtn);
      return actions;
    }

    private async _toggleMode(button: HTMLButtonElement, root: TeleVaultLocalRoots.RootStatus): Promise<void> {
      const nextMode: TeleVaultLocalRoots.RootMode = root.mode === 'mirror' ? 'backup' : 'mirror';
      const nextLabel = nextMode === 'mirror' ? 'Espelho' : 'Backup';
      const updated = await this._ipc.call<TeleVaultLocalRoots.RootStatus>(button, 'updateLocalRootMode', { id: root.id, mode: nextMode });
      if (!updated) {
        this._announce(`Falha ao alterar modo de ${root.displayName} para ${nextLabel}.`);
        return;
      }
      this._upsertRoot(updated);
      this._toast.show(`Modo de ${updated.displayName}: ${nextLabel}`);
      this._announce(`Modo de ${updated.displayName} alterado para ${nextLabel}.`);
    }

    private async _togglePaused(button: HTMLButtonElement, root: TeleVaultLocalRoots.RootStatus): Promise<void> {
      const nextPaused = !root.paused;
      const updated = await this._ipc.call<TeleVaultLocalRoots.RootStatus>(button, 'setLocalRootPaused', { id: root.id, paused: nextPaused });
      if (!updated) return;
      this._upsertRoot(updated);
      this._announce(`${updated.displayName} ${nextPaused ? 'pausado' : 'retomado'}.`);
    }

    private _openRemoveDialog(root: TeleVaultLocalRoots.RootStatus, opener: HTMLElement): void {
      const dialog = this._dom.byId<HTMLDialogElement>('local-root-remove-dialog');
      if (!dialog) return;
      this._pendingRemove = root;
      this._removeOpener = opener;
      this._dom.setText('local-root-remove-desc', `Remover "${root.displayName}" (${root.localPath}) do monitoramento. Destino remoto: ${root.remotePath}.`);
      const keepRadio = this._dom.byId<HTMLInputElement>('radioRemoveKeepRemote');
      if (keepRadio) keepRadio.checked = true;
      this._updateRemoveWarning();
      if (!dialog.open) dialog.showModal();
      // Safe default focus: always focus "Manter arquivos na nuvem" on open.
      keepRadio?.focus();
    }

    private _updateRemoveWarning(): void {
      const deleteRadio = this._dom.byId<HTMLInputElement>('radioRemoveDeleteRemote');
      const shouldDelete = !!(deleteRadio && deleteRadio.checked);
      this._dom.toggleHidden('localRootDeleteWarning', !shouldDelete);
      const confirmBtn = this._dom.byId<HTMLButtonElement>('btnConfirmLocalRootRemove');
      if (!confirmBtn) return;
      confirmBtn.classList.toggle('danger', shouldDelete);
      confirmBtn.classList.toggle('prim', !shouldDelete);
      confirmBtn.textContent = shouldDelete ? 'Remover e apagar na nuvem' : 'Remover vínculo';
    }

    private _closeRemoveDialog(): void {
      if (this._busy) return;
      this._dom.byId<HTMLDialogElement>('local-root-remove-dialog')?.close();
    }

    private _onRemoveDialogClosed(): void {
      const opener = this._removeOpener;
      this._pendingRemove = null;
      this._removeOpener = null;
      this._restoreFocus(opener);
    }

    private async _confirmRemoveRoot(): Promise<void> {
      const target = this._pendingRemove;
      if (!target || this._busy) return;
      const deleteRadio = this._dom.byId<HTMLInputElement>('radioRemoveDeleteRemote');
      const deleteRemote = !!(deleteRadio && deleteRadio.checked);
      const confirmBtn = this._dom.byId<HTMLButtonElement>('btnConfirmLocalRootRemove');
      this._busy = true;
      let result: TeleVaultLocalRoots.RemoveRootResult | null = null;
      try {
        result = await this._ipc.call<TeleVaultLocalRoots.RemoveRootResult>(confirmBtn, 'removeLocalRoot', { id: target.id, deleteRemote });
      } finally {
        this._busy = false;
      }
      if (!result || !result.removed) {
        this._announce(`Falha ao remover ${target.displayName}.`);
        return;
      }
      this._roots = this._roots.filter((root) => root.id !== target.id);
      this._renderRoots();
      this._syncPolling();
      this._removeOpener = this._dom.byId('btnAddLocalFolder');
      this._closeRemoveDialog();
      const note = result.deletedRemote ? 'Arquivos remotos apagados.' : 'Arquivos mantidos na nuvem.';
      this._toast.show(`Vínculo removido: ${target.displayName}. ${note}`);
      this._announce(`Vínculo ${target.displayName} removido. ${note}`);
    }

    private _makeBadge(text: string, cls: string): HTMLSpanElement {
      const span = document.createElement('span');
      span.className = `local-badge ${cls}`;
      span.textContent = text;
      return span;
    }

    private _makeListItem(text: string): HTMLLIElement {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }

    private _makeCodeListItem(pattern: string): HTMLLIElement {
      const li = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = pattern;
      li.append(code);
      return li;
    }

    private _emptyText(text: string): HTMLParagraphElement {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = text;
      return p;
    }

    private _announce(message: string): void {
      this._dom.setText('localRootsAnnouncer', message);
    }
  }
}
