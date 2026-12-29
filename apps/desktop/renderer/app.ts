// TypeScript (Browser), renderer/app.ts, TeleVault Renderer
// Global script: TeleVaultUI is a namespace shared by the modules (see globals.d.ts).

const SCREEN_MAP = {
  unidade: 'screenDrive',
  arquivos: 'screenFiles',
  transferencias: 'screenTransfers',
  sync: 'screenSync',
  opcoes: 'screenOptions',
  registro: 'screenLog',
  auditoria: 'screenAudit',
};

const CTRL_TAB_MAP = {
  '1': 'unidade',
  '2': 'sync',
  '4': 'registro',
  '5': 'auditoria',
};

const SLASH_FOCUS_MAP = {
  sync: 'chatFilter',
  registro: 'logFilter',
  auditoria: 'auditFilter',
  arquivos: 'file-search',
  transferencias: 'queueSearch',
};

class TeleVaultApp {
  private _dom: TeleVaultUI.DomHelper;
  private _toast: TeleVaultUI.ToastNotifier;
  private _ipc: TeleVaultUI.IpcClient;
  private _store: TeleVaultUI.StateStore;
  private _views: AppViews;
  private _localRoots: TeleVaultUI.LocalRootsView;
  private _renderVersion = 0;

  constructor() {
    this._dom = new TeleVaultUI.DomHelper();
    this._toast = new TeleVaultUI.ToastNotifier();
    this._ipc = new TeleVaultUI.IpcClient(window.api, this._dom, this._toast);
    this._store = new TeleVaultUI.StateStore(this._dom);
    this._views = this._createViews();
    this._localRoots = new TeleVaultUI.LocalRootsView({ dom: this._dom, ipc: this._ipc, toast: this._toast });
  }

  private _createViews(): AppViews {
    const deps: RendererViewDeps = { dom: this._dom, ipc: this._ipc, toast: this._toast, store: this._store };
    const vault = new TeleVaultUI.VaultView(deps);
    const files = new TeleVaultUI.FilesView(deps);
    const sync = new TeleVaultUI.SyncView(deps, (folder) => {
      const nav = this._dom.query('.nav[data-tela="arquivos"]');
      if (nav) this._navigateTo(nav);
      files.openDriveSyncForPaths([folder.path]);
    });
    return {
      brand: new TeleVaultUI.BrandView(this._dom),
      auth: new TeleVaultUI.AuthView(deps),
      vault,
      drive: new TeleVaultUI.DriveView(deps),
      transfers: new TeleVaultUI.TransfersView(deps),
      sync,
      options: new TeleVaultUI.OptionsView({ ...deps, onLogout: () => vault.resetAll() }),
      updates: new TeleVaultUI.UpdatesView(deps),
      logs: new TeleVaultUI.LogsView(deps),
      audit: new TeleVaultUI.AuditView(deps),
      files,
    };
  }

  start(): void {
    this._bindAllViews();
    this._bindWindowControls();
    this._bindNavigation();
    this._bindProfilePopover();
    this._bindKeyboardShortcuts();
    this._store.subscribe((state) => this._renderState(state));
    this._ipc.raw.aoMudarEstado((state) => this.render(state));
    this._ipc.raw.aoAvisoPerfilAntigo((warning) => this._showLegacyProfileNotice(warning));
    this._ipc.raw.aoAbrirArquivoNoTeleVault((relPath) => { void this._navigateToDrivePath(relPath); });
    this._dom.byId<HTMLButtonElement>('legacyProfileDismiss')?.addEventListener('click', () => {
      this._dom.toggleHidden('legacyProfileNotice', true);
    });
    this._dom.byId<HTMLButtonElement>('legacyProfileOpen')?.addEventListener('click', () => {
      void this._openLegacyProfileFolder();
    });
    // Let the main process deliver preserved-profile warnings before the initial
    // estado IPC can perform expensive synchronous index/telemetry work.
    window.api.rendererStartupReady();
    void this._ipc.call<RendererState>(null, 'estado').then((state) => {
      if (state) this.render(state);
    });
  }

  private async _navigateToDrivePath(relPath: string): Promise<void> {
    if (!this._store.isLoggedIn()) return;
    const nav = this._dom.query('.nav[data-tela="arquivos"]');
    if (nav) this._navigateTo(nav);
    await this._views.files.navigateToPath(relPath);
  }

  private _showLegacyProfileNotice(warning: { originalPath: string; dataPath: string; activeDataPath: string; message: string }): void {
    this._dom.setText('legacyProfileMessage', warning.message);
    this._dom.setText('legacyProfileDataPath', `Pasta de dados de origem: ${warning.dataPath}`);
    this._dom.setText('legacyProfilePath', `Perfil de origem: ${warning.originalPath}`);
    this._dom.setText('legacyProfileActivePath', `Pasta de dados em uso: ${warning.activeDataPath}`);
    this._dom.toggleHidden('legacyProfileNotice', false);
  }

  private async _openLegacyProfileFolder(): Promise<void> {
    const result = await this._ipc.call<{ opened: boolean; error?: string }>(this._dom.byId('legacyProfileOpen'), 'openLegacyProfileFolder');
    if (result?.opened) return;
    if (result?.error) this._toast.show(result.error, true);
  }

  render(state: RendererState, force = false): void {
    const before = this._renderVersion;
    this._store.setState(state);
    if (force && this._renderVersion === before) {
      this._renderState(state);
    }
  }

  private _renderState(state: RendererState): void {
    this._renderVersion += 1;
    this._applyWindowChrome(state);
    this._views.brand.render(state);
    this._views.auth.render(state);
    this._renderAuthenticatedScreen(state);
    this._views.vault.render(state);
    this._views.drive.render(state);
    this._views.updates.render(state);
    this._views.transfers.onStateChange(state);
  }

  /** Swaps the maximize/restore glyphs; the frame itself is drawn by the OS. */
  private _applyWindowChrome(state: RendererState): void {
    if (document.body) {
      document.body.classList.toggle('win-maximized', state.winMaximized === true);
    }
  }

  private _renderAuthenticatedScreen(state: RendererState): void {
    if (!this._store.isLoggedIn(state)) return;
    const screenId = (SCREEN_MAP as Record<string, string>)[this._store.screen] || 'screenDrive';
    this._store.showScreen(screenId);
    if (this._store.screen === 'sync') this._views.sync.render(state);
    if (this._store.screen === 'opcoes') this._views.options.render(state);
    if (this._store.screen === 'registro') this._views.logs.render(state.log || []);
    if (this._store.screen === 'auditoria') this._views.audit.renderTelemetry(state);
    if (this._store.screen === 'arquivos') this._views.files.render(state);
  }

  private _bindAllViews(): void {
    this._views.auth.bind();
    this._views.vault.bind();
    this._views.drive.bind();
    this._views.transfers.bind();
    this._views.sync.bind();
    this._localRoots.bind();
    this._views.options.bind();
    this._views.updates.bind();
    this._views.logs.bind();
    this._views.audit.bind();
    this._views.files.bind();
  }

  private _bindWindowControls(): void {
    this._dom.byId<HTMLButtonElement>('githubProfileLink')?.addEventListener('click', () => {
      void this._ipc.call(null, 'openGithubProfile');
    });
    this._dom.byId('btnWinMin')!.onclick = () => this._ipc.raw.winMinimize();
    this._dom.byId('btnWinMax')!.onclick = () => this._ipc.raw.winMaximize();
    this._dom.byId('btnWinClose')!.onclick = () => this._ipc.raw.winClose();
  }

  private _navBeforeProfilePopover: HTMLElement | null = null;

  private _bindProfilePopover(): void {
    const wrap = this._dom.query('[data-profile-wrap]');
    const trigger = this._dom.query('[data-profile-trigger]');
    const popover = this._dom.query('[data-profile-popover]');
    if (!wrap || !trigger || !popover) return;
    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      if (popover.classList.contains('hidden')) {
        this._openProfilePopover(trigger, popover);
        return;
      }
      this._closeProfilePopover(trigger, popover, true);
    });
    for (const item of this._dom.queryAll('[data-profile-action]', popover)) {
      item.addEventListener('click', () => {
        this._closeProfilePopover(trigger, popover, true);
        void this._runProfileAction(item.dataset.profileAction || '');
      });
    }
    document.addEventListener('click', (event) => {
      if (wrap.contains(event.target as Node)) return;
      this._closeProfilePopover(trigger, popover, true);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      this._closeProfilePopover(trigger, popover, true);
    });
  }

  // N1 (Iris): Opções não é item da sidebar, então o ativo sai da nav
  // enquanto o popover está aberto e o realce vai para o gatilho do perfil.
  private _openProfilePopover(trigger: HTMLElement, popover: HTMLElement): void {
    this._navBeforeProfilePopover = this._activeNav();
    this._clearNavActive();
    trigger.classList.add('active');
    this._setProfilePopoverOpen(trigger, popover, true);
  }

  private _closeProfilePopover(trigger: HTMLElement, popover: HTMLElement, restoreNav: boolean): void {
    if (popover.classList.contains('hidden')) return;
    trigger.classList.remove('active');
    this._setProfilePopoverOpen(trigger, popover, false);
    if (restoreNav) this._restoreNavActive();
    this._navBeforeProfilePopover = null;
  }

  private _setProfilePopoverOpen(trigger: HTMLElement, popover: HTMLElement, open: boolean): void {
    popover.classList.toggle('hidden', !open);
    trigger.setAttribute('aria-expanded', String(open));
  }

  private _activeNav(): HTMLElement | null {
    const active = this._dom.queryAll('.nav').filter((btn) => btn.classList.contains('active'));
    return active[0] || null;
  }

  private _clearNavActive(): void {
    for (const btn of this._dom.queryAll('.nav')) btn.classList.remove('active');
  }

  private _restoreNavActive(): void {
    const previous = this._navBeforeProfilePopover;
    if (!previous || this._activeNav()) return;
    previous.classList.add('active');
  }

  private async _runProfileAction(action: string): Promise<void> {
    if (action === 'options') {
      // Opções saiu da sidebar: acesso somente pelas configurações do usuário.
      // Nenhum item da sidebar fica ativo enquanto screenOptions está visível.
      this._clearNavActive();
      this._navBeforeProfilePopover = null;
      this._store.setScreen('opcoes');
      this._onScreenActivated('opcoes');
      this._store.showScreen('screenOptions');
      if (this._store.state) this.render(this._store.state, true);
      return;
    }
    if (action === 'lock') {
      await this._ipc.call(null, 'vaultBloquear');
      return;
    }
    if (action === 'logout') {
      if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
      await this._ipc.call(null, 'sair');
    }
  }

  private _bindNavigation(): void {
    for (const btn of this._dom.queryAll('.nav')) {
      btn.addEventListener('click', () => this._navigateTo(btn));
    }
  }

  private _navigateTo(activeBtn: HTMLElement): void {
    const state = this._store.state;
    if (state && state.mounting && !state.mounted) return;
    for (const btn of this._dom.queryAll('.nav')) {
      btn.classList.toggle('active', btn === activeBtn);
    }
    const screen = activeBtn.dataset.tela || '';
    this._store.setScreen(screen);
    this._onScreenActivated(screen);
    if (this._store.state) this.render(this._store.state, true);
  }

  private _onScreenActivated(screen: string): void {
    this._localRoots.setScreenActive(screen === 'sync');
    if (screen === 'opcoes') this._views.options.load();
    if (screen === 'sync') {
      this._views.sync.ensureChatsLoaded();
      this._localRoots.ensureLoaded();
    }
    if (screen === 'auditoria') this._views.audit.load();
    if (screen === 'arquivos') void this._views.files.refresh();
  }

  private _bindKeyboardShortcuts(): void {
    document.addEventListener('keydown', (e) => this._handleKeydown(e));
  }

  private _handleKeydown(e: KeyboardEvent): void {
    const state = this._store.state;
    if (state && state.mounting && !state.mounted) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (this._handleCtrlShortcut(e)) return;
    }
    if (this._isTypingFocused()) return;
    this._handlePlainShortcut(e);
  }

  private _isTypingFocused(): boolean {
    const tag = document.activeElement && document.activeElement.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  private _handleCtrlShortcut(e: KeyboardEvent): boolean {
    if (this._trySwitchTabShortcut(e)) return true;
    return this._tryActionShortcut(e);
  }

  private _trySwitchTabShortcut(e: KeyboardEvent): boolean {
    const targetScreen = (CTRL_TAB_MAP as Record<string, string>)[e.key];
    if (!targetScreen || !this._store.isLoggedIn()) return false;
    e.preventDefault();
    const btn = this._dom.query(`.nav[data-tela="${targetScreen}"]`);
    if (btn) btn.click();
    return true;
  }

  private _tryActionShortcut(e: KeyboardEvent): boolean {
    const key = e.key.toLowerCase();
    const screen = this._store.screen;
    if (key === 'k' && screen === 'arquivos') {
      e.preventDefault();
      this._dom.byId('file-search')?.focus();
      return true;
    }
    const actionMap: Record<string, string | null> = {
      k: screen === 'registro' ? 'btnClearLogs' : null,
      e: screen === 'auditoria' ? 'btnAuditExport' : null,
      s: screen === 'sync' ? 'btnSyncNow' : null,
      o: screen === 'unidade' ? 'btnVaultImportUnlock' : null,
    };
    const btnId = actionMap[key];
    if (!btnId) return false;
    e.preventDefault();
    this._dom.byId(btnId)!.click();
    return true;
  }

  private _handlePlainShortcut(e: KeyboardEvent): void {
    if (e.key === '/') {
      this._focusScreenFilter(e);
      return;
    }
    if (this._handleDriveShortcut(e)) return;
    if (this._store.screen !== 'registro') return;
    if (e.code === 'Space') this._triggerShortcutClick(e, 'btnPauseLogs');
    if (e.key === 'End') this._triggerShortcutClick(e, 'btnLogEnd');
  }

  /**
   * The drive card advertises two bare-key shortcuts (⌥E unmount, Enter open).
   * Both are no-ops when the target button is hidden, so an unmounted drive
   * cannot be ejected twice and a locked drive cannot be opened.
   */
  private _handleDriveShortcut(e: KeyboardEvent): boolean {
    if (e.altKey && e.key.toLowerCase() === 'e') {
      const unmount = this._dom.byId('btnUnmount');
      if (!unmount || unmount.classList.contains('hidden')) return false;
      this._triggerShortcutClick(e, 'btnUnmount');
      return true;
    }
    if (e.key === 'Enter' && this._store.screen === 'unidade') {
      const open = this._dom.byId('btnOpenDrive');
      if (!open || open.classList.contains('hidden')) return false;
      this._triggerShortcutClick(e, 'btnOpenDrive');
      return true;
    }
    return false;
  }

  private _focusScreenFilter(e: KeyboardEvent): void {
    const targetId = (SLASH_FOCUS_MAP as Record<string, string>)[this._store.screen];
    if (!targetId) return;
    e.preventDefault();
    this._dom.byId(targetId)!.focus();
  }

  private _triggerShortcutClick(e: KeyboardEvent, buttonId: string): void {
    e.preventDefault();
    this._dom.byId(buttonId)!.click();
  }
}

const app = new TeleVaultApp();
app.start();
