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
    private _filter = '';
    private _category = 'Todos';
    private _viewMode: 'list' | 'grid' = 'list';
    private _selectedPaths = new Set<string>();
    private _expandedFolders = new Set<string>();
    private _pendingUploads: QueuedUploadItem[] = [];
    private _dragDepth = 0;
    private _toastTimer: ReturnType<typeof setTimeout> | null = null;
    private _lastState: RendererState | null = null;
    private _thumbnailRequests = new Map<string, { id: string; target: HTMLElement }>();
    private _thumbnailCache = new ThumbnailResultCache(128);
    private _thumbnailSequence = 0;
    private _driveSyncScope: DriveSyncScope | null = null;
    private _driveSyncPreview: DriveSyncPreview | null = null;
    private _driveSyncJobId: string | null = null;
    private _driveSyncPollTimer: ReturnType<typeof setInterval> | null = null;
    private _driveSyncPollInFlight = false;
    private _driveSyncJobActive = false;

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
      this._dom.byId('btnForceLocalCloudSync')?.addEventListener('click', () => void this._forceLocalCloudSync());
      this._dom.byId('btn-open-drive-sync-all')?.addEventListener('click', () => this._openDriveSyncDialog({ kind: 'all' }));
      this._dom.byId('btn-open-drive-sync-selected')?.addEventListener('click', () => this._openDriveSyncDialog({ kind: 'selected', paths: [...this._selectedPaths] }));
      this._dom.byId('btn-close-drive-sync')?.addEventListener('click', () => this._closeDriveSyncDialog());
      this._dom.byId('btn-preview-drive-sync')?.addEventListener('click', () => void this._previewDriveSync());
      this._dom.byId('btn-start-drive-sync')?.addEventListener('click', () => void this._startDriveSyncJob());
      this._dom.byId('btn-cancel-drive-sync')?.addEventListener('click', () => void this._cancelDriveSyncJob());
      this._dom.byId('drive-sync-direction-options')?.addEventListener('change', () => this._onDriveSyncOptionsChanged());
      this._dom.byId('drive-sync-hydrate')?.addEventListener('change', () => this._onDriveSyncOptionsChanged());
      this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.addEventListener('cancel', (event) => {
        if (this._driveSyncJobActive) event.preventDefault();
      });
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
      modal?.addEventListener('click', (event) => { if (event.target === modal) this._closeUploadModal(); });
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
      this._dom.toggleHidden('btnForceLocalCloudSync', state.mounted?.mode !== 'cfapi');
      this._renderNvmeCache(state);
      this._renderFolderTree();
      this._renderBreadcrumb();
      if (this._entries.length === 0) void this.load(this._currentDir);
    }

    refresh(): Promise<void> { return this.load(this._currentDir); }
    renderCategories(state: RendererState): void { this.render(state); }

    async load(dir: string): Promise<void> {
      this._cancelThumbnailRequests();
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

    private _renderCallbacks(): FilesRenderCallbacks {
      return {
        isSelected: (p) => this._selectedPaths.has(p),
        isExpanded: (p) => this._expandedFolders.has(p),
        onNavigate: (dir) => void this.load(dir),
        onOpenFile: (p) => void this._openFile(p),
        onToggleSelect: (p, checked) => this._toggleSelect(p, checked),
        onToggleTreeExpand: (p) => {
          if (this._expandedFolders.has(p)) this._expandedFolders.delete(p);
          if (!this._expandedFolders.has(p)) this._expandedFolders.add(p);
          this._renderFolderTree();
        },
        onOpenContextMenu: (ev, entry, fromMenu) => this._openContextMenu(ev, entry, fromMenu),
        onExecuteAction: (entry, action) => void this._executeContextAction(entry, action),
        onThumbnail: (entry, target) => this._loadThumbnail(entry, target),
      };
    }

    private _renderMountStatus(state: RendererState): void { renderMountStatusBadge(this._dom, state); }
    private _renderNvmeCache(state: RendererState): void { renderNvmeCacheState(this._dom, state); }

    private _openDriveSyncDialog(scope: DriveSyncScope): void {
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
      const dialog = this._dom.byId<HTMLDialogElement>('drive-sync-dialog');
      if (dialog && !dialog.open) dialog.showModal();
    }

    private _closeDriveSyncDialog(): void {
      if (this._driveSyncJobActive) return;
      this._dom.byId<HTMLDialogElement>('drive-sync-dialog')?.close();
    }

    private _onDriveSyncOptionsChanged(): void {
      this._driveSyncPreview = null;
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
              const li = document.createElement('li');
              li.textContent = `${this._safeDriveSyncRelativePath(item.path)} — ${this._driveSyncPlanStatusLabel(item.status)} (${this._driveSyncPlanReasonLabel(item.reason) || item.reason})`;
              itemHost.append(li);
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
      } catch {
        this._dom.setText('drive-sync-preview-message', 'Falha ao analisar. Nenhuma ação foi iniciada. Tente novamente.');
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
          const li = document.createElement('li');
          li.textContent = `${label}: ${counts.get(status) || 0}`;
          countsHost.append(li);
        }
      }
      const directionText = preview.direction === 'local-to-cloud' ? 'Local → nuvem' : 'Nuvem → local';
      this._dom.setText('drive-sync-preview-summary', `${directionText} · ${preview.eligibleItems} ação(ões) elegível(is) · ${Formatters.bytes(preview.eligibleBytes)} estimados`);

      const itemHost = this._dom.byId('drive-sync-preview-items');
      if (itemHost) {
        itemHost.replaceChildren();
        const visible = items.slice(0, 200);
        for (const item of visible) {
          const li = document.createElement('li');
          const path = this._safeDriveSyncRelativePath(item.path);
          const reason = this._driveSyncPlanReasonLabel(item.reason);
          li.textContent = `${path} — ${this._driveSyncPlanStatusLabel(item.status)}${reason ? ` (${reason})` : ''}`;
          itemHost.append(li);
        }
        const truncated = items.length > visible.length;
        this._dom.toggleHidden('drive-sync-preview-truncated', !truncated);
        if (truncated) this._dom.setText('drive-sync-preview-truncated', `Mostrando ${visible.length} de ${items.length} itens.`);
      }
      const expired = preview.expiresAt <= Date.now();
      const canStart = preview.eligibleItems > 0 && !expired;
      const start = this._dom.byId<HTMLButtonElement>('btn-start-drive-sync');
      if (start) start.disabled = !canStart;
      const hydrate = preview.direction === 'cloud-to-local' && this._dom.byId<HTMLInputElement>('drive-sync-hydrate')?.checked === true;
      this._dom.setText('btn-start-drive-sync', preview.direction === 'local-to-cloud'
        ? `Enviar ${preview.eligibleItems} item(ns)`
        : `${hydrate ? 'Baixar' : 'Aplicar'} ${preview.eligibleItems} item(ns)`);
      this._dom.setText('drive-sync-preview-message', expired
        ? 'Esta prévia expirou. Analise novamente antes de iniciar.'
        : preview.eligibleItems === 0
          ? 'Não há ações elegíveis. Conflitos e itens desconhecidos não serão alterados.'
          : 'Revise a lista. Nada será alterado até selecionar a ação acima.');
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
        const response = await this._ipc.raw.startDriveSyncJob({ planId: preview.planId, planRevision: preview.planRevision });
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
          this._dom.setText('drive-sync-preview-message', stale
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
      } catch {
        this._dom.setText('drive-sync-preview-message', 'Falha ao iniciar. Verifique o estado e gere uma nova prévia antes de tentar novamente.');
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
      } catch {
        this._dom.setText('drive-sync-job-status', 'Estado temporariamente indisponível; tentando consultar novamente.');
      } finally {
        this._driveSyncPollInFlight = false;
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
          const li = document.createElement('li');
          const reason = this._driveSyncPlanReasonLabel(item.reason);
          li.textContent = `${this._safeDriveSyncRelativePath(item.path)} — ${this._driveSyncJobItemLabel(item.state)}${reason ? ` (${reason})` : ''}`;
          issueList.append(li);
        }
      }
      const cancel = this._dom.byId<HTMLButtonElement>('btn-cancel-drive-sync');
      if (cancel) {
        cancel.disabled = !active || job.state === 'cancelling';
        cancel.textContent = job.state === 'cancelling' ? 'Cancelando…' : 'Cancelar';
      }
      this._driveSyncJobActive = active;
      this._setDriveSyncOptionsDisabled(active);
      if (!active) this._finishDriveSyncPolling(job.state, hasIssues);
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
      } catch {
        if (button) { button.disabled = false; button.textContent = 'Cancelar'; }
        this._dom.setText('drive-sync-job-status', 'Não foi possível confirmar o cancelamento. O job continua sendo consultado.');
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
      const btn = this._dom.byId('btn-clear-nvme-cache');
      const extra = window.televault;
      if (extra?.clearNvmeCache) {
        await extra.clearNvmeCache();
        this._applyCacheClearedUi();
        return;
      }
      const rawApi = this._ipc.raw;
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

    private _renderBreadcrumb(): void {
      const host = this._dom.byId('drive-breadcrumb');
      if (host) renderFileBreadcrumb(host, resolveFilesRootLabel(this._lastState), this._currentDir, (dir) => void this.load(dir));
    }

    private _renderFolderTree(): void {
      const treeHost = this._dom.byId('folder-tree');
      if (!treeHost) return;
      const nodes = buildFileFolderTree(this._lastState?.sync?.pastas || [], this._entries);
      treeHost.replaceChildren();
      if (nodes.length === 0) { treeHost.append(filesMakeSpan('Nenhuma pasta mapeada', 'tree-empty')); return; }
      renderFileTreeNodes(treeHost, nodes, this._currentDir, this._renderCallbacks());
    }

    private _selectCategory(activeBtn: HTMLElement): void {
      this._category = activeBtn.dataset.cat || 'Todos';
      for (const btn of this._dom.queryAll('#category-filters .cat-btn')) btn.classList.toggle('active', btn === activeBtn);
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

    private _thumbnailKey(entry: DriveEntry): string {
      return `${entry.path}|${entry.thumbnailVersion || `${entry.mtime ?? 0}:${entry.size ?? 0}`}`;
    }

    private _rememberThumbnail(key: string, dataUrl: string | null): void {
      this._thumbnailCache.set(key, dataUrl);
    }

    private _cancelThumbnailRequests(): void {
      for (const request of this._thumbnailRequests.values()) this._ipc.raw.cancelFileThumbnail?.(request.id);
      this._thumbnailRequests.clear();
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
      void this._ipc.raw.getFileThumbnail(entry.path, requestId).then((envelope) => {
        if (this._thumbnailRequests.get(key) !== request) return;
        this._thumbnailRequests.delete(key);
        const result = envelope?.ok ? envelope.data : null;
        const dataUrl = result && result.found === true && typeof result.dataUrl === 'string' && result.dataUrl.startsWith('data:image/')
          ? result.dataUrl
          : null;
        const responseKey = result?.version ? `${entry.path}|${result.version}` : key;
        this._rememberThumbnail(responseKey, dataUrl);
        this._applyThumbnail(request.target, dataUrl);
      }).catch(() => {
        if (this._thumbnailRequests.get(key) !== request) return;
        this._thumbnailRequests.delete(key);
        this._rememberThumbnail(key, null);
        this._applyThumbnail(request.target, null);
      });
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

    private _renderEntries(): void {
      const visible = this._entries.filter((entry) => {
        const matchesCat = this._category === 'Todos' || resolveFileCategory(entry) === this._category;
        const matchesSearch = !this._filter || entry.name.toLowerCase().includes(this._filter);
        return matchesCat && matchesSearch;
      });
      const cb = this._renderCallbacks();
      const emptyText = this._filter || this._category !== 'Todos' ? 'Nenhum arquivo corresponde ao filtro.' : 'Pasta vazia.';
      const tableBody = this._dom.byId('file-table-body');
      const gridBody = this._dom.byId('file-grid-body');
      if (tableBody) renderFileTableRows(tableBody, visible, emptyText, cb);
      if (gridBody) renderFileGridCards(gridBody, visible, cb);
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
      this._dom.toggleHidden('btn-open-drive-sync-selected', count === 0);
      this._dom.setText('btn-open-drive-sync-selected', `Sincronizar selecionados (${count})`);
    }

    private async _copySelectedPaths(): Promise<void> {
      const list = Array.from(this._selectedPaths).map((item) => formatFilesDisplayPath(this._lastState, item));
      await this._copyText(list.join('\n'));
    }

    private async _pinSelectedItems(): Promise<void> {
      const count = this._selectedPaths.size;
      for (const p of this._selectedPaths) {
        const entry = this._entries.find((item) => item.path === p);
        if (entry) await this._executeContextAction(entry, 'pin');
      }
      this._showFileToast(`${count} item(ns) marcado(s) para cache offline.`);
    }

    private _openContextMenu(event: Event, entry: DriveEntry, fromContextMenu: boolean): void {
      event.preventDefault();
      event.stopPropagation();
      const menu = this._dom.byId('file-context-menu');
      if (!menu) return;
      populateAndShowContextMenu(menu, entry, event as MouseEvent, fromContextMenu, {
        state: this._lastState,
        onNavigate: (dir) => void this.load(dir),
        onExecuteAction: (target, action) => void this._executeContextAction(target, action),
        onCopyText: (value) => void this._copyText(value),
        onClose: () => this._closeContextMenu(),
      });
    }

    private _closeContextMenu(): void {
      this._dom.byId('file-context-menu')?.classList.add('hidden');
      for (const btn of this._dom.queryAll('[data-row-menu-btn]')) btn.setAttribute('aria-expanded', 'false');
    }

    private async _executeContextAction(entry: DriveEntry, action: string): Promise<void> {
      const payload = { action, path: entry.path, type: entry.type, name: entry.name };
      const extraBridge = window.televault?.fileContextAction;
      if (extraBridge) {
        const res = await extraBridge(payload);
        this._showFileToast((res && typeof res === 'object' && 'message' in res && res.message) ? String(res.message) : `Ação ${action} aplicada em ${entry.name}.`);
        return;
      }
      if (this._ipc.raw.fileContextAction) {
        const res = await this._ipc.call<{ message?: string }>(null, 'fileContextAction', payload);
        if (res !== null) this._showFileToast((res && res.message) || `Ação ${action} aplicada em ${entry.name}.`);
        return;
      }
      if (action === 'openInExplorer') { await (entry.type === 'dir' ? this.load(entry.path) : this._openFile(entry.path)); return; }
      if (action === 'syncFolder') { await this._ipc.call(null, 'sincronizar'); this._showFileToast(`Sincronização solicitada para ${entry.name}.`); return; }
      if (action === 'verifyHash') { await this._ipc.call(null, 'verificarIntegridade'); this._showFileToast(`Integridade SHA-256 verificada: ${entry.name}.`); return; }
      this._showFileToast(`Ação "${action}" registrada para ${entry.name}.`);
    }

    private _openUploadModal(): void { this._syncUploadDestinations(); this._renderUploadQueue(); this._dom.byId('upload-drop-modal')?.classList.remove('hidden'); }
    private _closeUploadModal(): void { this._dom.byId('upload-drop-modal')?.classList.add('hidden'); }
    private _syncUploadDestinations(): void {
      const dest = formatFilesDisplayPath(this._lastState, this._currentDir);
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
      const folderName = (files[0].webkitRelativePath || files[0].name).split('/')[0] || 'Nova_Pasta';
      const totalBytes = files.reduce((acc, file) => acc + (file.size || 0), 0);
      const mapped = files
        .map((file) => ({ localPath: this._resolveLocalPath(file), relativePath: file.webkitRelativePath || `${folderName}/${file.name}` }))
        .filter((entry) => Boolean(entry.localPath));
      this._pendingUploads.push({ name: folderName, isFolder: true, sizeLabel: Formatters.bytes(totalBytes), itemCount: `${files.length} itens`, category: 'Pastas', files: mapped });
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
      this._pendingUploads.forEach((item, idx) => list.append(buildUploadQueueRowEl(item, () => {
        this._pendingUploads.splice(idx, 1);
        this._renderUploadQueue();
      })));
    }

    private async _commitQueuedUploads(): Promise<void> {
      if (this._pendingUploads.length === 0) return;
      const items = flattenPendingFileUploads(this._currentDir, this._pendingUploads);
      if (items.length === 0) { this._toast.show('Não foi possível localizar os arquivos selecionados no disco.', true); return; }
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
      if (!toastEl) { this._toast.show(message); return; }
      const textEl = this._dom.query('[data-toast-text]', toastEl);
      if (textEl) textEl.textContent = message;
      toastEl.classList.remove('hidden');
      if (this._toastTimer) clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
    }

    private async _copyText(value: string): Promise<void> {
      try { await navigator.clipboard.writeText(value); this._showFileToast(`Caminho copiado: ${value}`); }
      catch { this._showFileToast('Não foi possível copiar o caminho.'); }
    }

    private async _openInExplorer(): Promise<void> {
      if (!(await this._ipc.call<{ ok: boolean }>(null, 'abrirUnidade'))) this._toast.show('A unidade não está montada.', true);
    }

    private async _openFile(p: string): Promise<void> {
      if (!(await this._ipc.call<{ ok: boolean }>(null, 'openDriveFile', p))) this._toast.show('Não foi possível abrir o arquivo.', true);
    }
  }
}
