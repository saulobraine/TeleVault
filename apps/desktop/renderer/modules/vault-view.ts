// TypeScript (Browser), renderer/modules/vault-view.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;

  const VAULT_LABELS: Record<string, string> = { 'sem-cofre': 'Sem cofre', bloqueado: 'Bloqueado', desbloqueado: 'Desbloqueado' };
  const VAULT_CLASSES: Record<string, string> = { 'sem-cofre': 'no-vault', bloqueado: 'locked', desbloqueado: 'unlocked' };
  const STRENGTH_LABELS = ['Use pelo menos 8 caracteres', 'Senha fraca', 'Senha razoável', 'Senha boa', 'Senha forte'];

  export class KeyImportFlow {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _onBeforeOpen: () => void;
    private _card: HTMLElement | null;
    private _btnOpen: HTMLElement;
    private _box: HTMLElement;
    private _input: HTMLInputElement;
    private _btnConfirm: HTMLButtonElement;
    private _btnCancel: HTMLButtonElement;
    private _rememberId: string;
    private _pendingPath: string | null;

    constructor(ids: KeyImportIds, deps: { dom: DomHelper; ipc: IpcClient; toast: ToastNotifier; onBeforeOpen: () => void }) {
      this._dom = deps.dom;
      this._ipc = deps.ipc;
      this._toast = deps.toast;
      this._onBeforeOpen = deps.onBeforeOpen;
      this._card = this._dom.byId(ids.cardId);
      this._btnOpen = this._dom.byId<HTMLButtonElement>(ids.openBtnId)!;
      this._box = this._dom.byId(ids.boxId)!;
      this._input = this._dom.byId<HTMLInputElement>(ids.inputId)!;
      this._btnConfirm = this._dom.byId<HTMLButtonElement>(ids.confirmBtnId)!;
      this._btnCancel = this._dom.byId<HTMLButtonElement>(ids.cancelBtnId)!;
      this._rememberId = ids.rememberChkId;
      this._pendingPath = null;
    }

    bind(): void {
      this._btnOpen.onclick = () => this._openPicker();
      this._btnConfirm.onclick = () => this._confirmPassword();
      this._btnCancel.onclick = () => this._cancel();
      this._input.addEventListener('keydown', (e) => this._handleKey(e));
    }

    reset(): void {
      this._pendingPath = null;
      this._input.value = '';
      this._box.classList.add('hidden');
    }

    private _shouldRemember(): boolean {
      const chk = this._dom.byId<HTMLInputElement>(this._rememberId);
      return !!(chk && !chk.disabled && chk.checked);
    }

    private async _openPicker(): Promise<void> {
      this._onBeforeOpen();
      this._dom.clearInlineError(this._card);
      try {
        const res = await this._ipc.call<KeyImportResult>(this._btnOpen, 'vaultImportarChave', { remember: this._shouldRemember() });
        this._handleImportResponse(res, true);
      } finally {
        this._input.value = '';
      }
    }

    private async _confirmPassword(): Promise<void> {
      if (!this._pendingPath) {
        this._onBeforeOpen();
        return;
      }
      const exportPassword = this._input.value;
      if (!exportPassword) {
        this._showCardError('Informe a senha do arquivo de chave.');
        return;
      }
      try {
        const res = await this._ipc.call<KeyImportResult>(this._btnConfirm, 'vaultImportarChave', {
          filePath: this._pendingPath,
          exportPassword,
          remember: this._shouldRemember(),
        });
        this._handleImportResponse(res, false);
      } finally {
        this._input.value = '';
      }
    }

    private _handleImportResponse(res: KeyImportResult | null, isInitial: boolean): void {
      if (!res || res.cancelled) {
        if (!isInitial) this._onBeforeOpen();
        return;
      }
      if (res.needPassword) {
        this._pendingPath = res.filePath || this._pendingPath;
        this._box.classList.remove('hidden');
        setTimeout(() => this._input.focus(), 40);
        return;
      }
      if (!isInitial) this._onBeforeOpen();
      this._toast.show('Chave importada e cofre desbloqueado.');
    }

    private _cancel(): void {
      this._onBeforeOpen();
      this._dom.clearInlineError(this._card);
      this._ipc.raw.vaultImportarChave({ cancel: true }).catch(() => {});
    }

    private _handleKey(e: KeyboardEvent): void {
      if (e.key === 'Enter') this._btnConfirm.click();
      if (e.key === 'Escape') this._btnCancel.click();
    }

    private _showCardError(message: string): void {
      this._toast.show(message, true);
      this._dom.showInlineError(this._card, message);
    }
  }

  export class VaultView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _store: StateStore;
    private _lastVaultStatus: VaultStatus | null;
    private _importFlows: KeyImportFlow[];

    constructor({ dom, ipc, toast, store }: RendererViewDeps) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._store = store;
      this._lastVaultStatus = null;
      this._importFlows = [];
    }

    bind(): void {
      this._bindPasswordToggles();
      this._bindVaultActions();
      this._bindImportFlows();
      this._bindEnterShortcuts();
    }

    resetAll(): void {
      this.closeImportFlows();
      this.clearAllPasswords();
    }

    closeImportFlows(): void {
      for (const flow of this._importFlows) flow.reset();
    }

    clearAllPasswords(): void {
      this._dom.clearInputs(
        'inpVaultCreatePassword',
        'inpVaultCreateConfirm',
        'inpVaultUnlockPassword',
        'inpVaultCurrentPassword',
        'inpVaultChangeNew',
        'inpVaultChangeConfirm',
        'inpVaultExportPassword',
        'inpImportPasswordCreate',
        'inpImportPasswordUnlock',
        'inpImportPasswordOptions',
      );
    }

    render(state: RendererState): void {
      const loggedIn = this._store.isLoggedIn(state);
      const vault: VaultState = state.vault || { status: 'sem-cofre', remembered: false, canRemember: false, remoteLocked: false };
      const status = vault.status || 'sem-cofre';
      const changed = status !== this._lastVaultStatus;
      const lockedOrMissing = loggedIn && status !== 'desbloqueado';

      this._toggleMainVaultPanels(loggedIn, status, lockedOrMissing, vault.remoteLocked);
      this._renderGhostInfo(state);
      this._syncAllDpapiOptions(vault, changed, status);
      if (changed) this._clearErrorsOnTransition();
      this._renderVaultOptionsStatus(vault, status);
      this._lastVaultStatus = status;
    }

    private _toggleMainVaultPanels(loggedIn: boolean, status: VaultStatus, lockedOrMissing: boolean, remoteLocked: boolean): void {
      this._dom.toggleHidden('wrapCreateVault', !(loggedIn && status === 'sem-cofre'));
      // Unlock has its own screen now; only the inner card toggles.
      this._dom.toggleHidden('wrapUnlockVault', !(loggedIn && status === 'bloqueado'));
      this._dom.toggleHidden('vaultGhostPreview', !lockedOrMissing);
      this._dom.toggleHidden('vaultDiagStrip', !lockedOrMissing);
      this._dom.toggleHidden('driveHero', lockedOrMissing);
      this._dom.toggleHidden('driveGrid', lockedOrMissing);
      // Transfers moved to its own screen; the drive no longer hosts the card.
      this._dom.toggleHidden('remoteIndexNotice', !remoteLocked);
    }

    private _renderGhostInfo(state: RendererState): void {
      const t = state.telemetry || {};
      this._dom.setText('remoteChannelName', (state.channel && state.channel.title) || (state.brand && state.brand.channelTitle) || 'TeleVault Storage');
      this._dom.setText('remoteChunks', `${t.indexItemsCount || 0} itens`);
      this._dom.setText('vaultClientId', t.clientId || '—');
      this._dom.setText('vaultDcLabel', t.dcLabel || 'Desconectado');
      this._dom.setText('ghostTitle', `Unidade ${state.letter || 'T'}:\\ (${(state.brand && state.brand.appName) || 'TeleVault'}) aguardando montagem`);
      this._dom.setText('ghostUsage', `${Formatters.bytes((state.stats && state.stats.bytes) || 0)} / Ilimitado`);
    }

    private _syncAllDpapiOptions(vault: VaultState, changed: boolean, status: VaultStatus): void {
      this._syncDpapiOption('chkVaultCreateRemember', 'vaultCreateDpapiHint', vault.canRemember, false, changed && status === 'sem-cofre');
      this._syncDpapiOption('chkVaultUnlockRemember', 'vaultUnlockDpapiHint', vault.canRemember, vault.remembered, changed && status === 'bloqueado');
      this._syncDpapiOption('chkVaultChangeRemember', 'vaultChangeDpapiHint', vault.canRemember, vault.remembered, changed && status === 'desbloqueado');
      this._syncDpapiOption('chkVaultImportOptionsRemember', 'vaultImportOptionsDpapiHint', vault.canRemember, vault.remembered, changed);
    }

    private _syncDpapiOption(chkId: string, hintId: string, canRemember: boolean, defaultChecked: boolean, syncChecked: boolean): void {
      const chk = this._dom.byId<HTMLInputElement>(chkId);
      if (!chk) return;
      const available = !!canRemember;
      chk.disabled = !available;
      const label = chk.closest('.switch-row-base');
      if (label) label.classList.toggle('disabled', !available);
      this._dom.toggleHidden(hintId, available);
      if (!available) {
        chk.checked = false;
        return;
      }
      if (syncChecked) chk.checked = !!defaultChecked;
    }

    private _clearErrorsOnTransition(): void {
      this.closeImportFlows();
      this._dom.clearInlineError(this._dom.byId('cardCreateVault'));
      this._dom.clearInlineError(this._dom.byId('cardUnlockVault'));
      this._dom.clearInlineError(this._dom.byId('cardVaultOptions'));
    }

    private _renderVaultOptionsStatus(vault: VaultState, status: VaultStatus): void {
      const badge = this._dom.byId('vaultStateBadge');
      if (badge) {
        badge.textContent = VAULT_LABELS[status] || 'Sem cofre';
        badge.className = `vault-badge ${VAULT_CLASSES[status] || 'no-vault'}`;
      }
      this._dom.setText('infoVaultRemember', vault.remembered ? 'Chave lembrada neste computador (DPAPI).' : '');
      this._dom.setText('chipOptionsDpapi', vault.canRemember ? 'Auto-salvamento ativo · DPAPI OK' : 'DPAPI indisponível');
      this._dom.toggleHidden('btnVaultLock', status !== 'desbloqueado');
      this._dom.byId<HTMLButtonElement>('btnVaultLock')!.disabled = status !== 'desbloqueado';
      this._dom.toggleHidden('secChangePassword', status !== 'desbloqueado');
      this._dom.toggleHidden('secExportKey', status !== 'desbloqueado');
      this._dom.toggleHidden('changePasswordLockedHint', status === 'desbloqueado');
    }

    private _bindPasswordToggles(): void {
      this._dom.byId('btnToggleUnlockPwd')!.onclick = () => this._togglePwdField('inpVaultUnlockPassword', 'btnToggleUnlockPwd', true);
      this._dom.byId('btnToggleNewPwd')!.onclick = () => this._togglePwdField('inpVaultChangeNew', 'btnToggleNewPwd', false);
      this._dom.byId<HTMLInputElement>('inpVaultChangeNew')!.addEventListener('input', (e) => this._updateStrengthMeter((e.target as HTMLInputElement).value || ''));
    }

    private _togglePwdField(inputId: string, btnId: string, eyeShowsOnVisible: boolean): void {
      const inp = this._dom.byId<HTMLInputElement>(inputId)!;
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      this._dom.byId(btnId)!.replaceChildren(Icons.eye(eyeShowsOnVisible ? show : !show));
    }

    private _updateStrengthMeter(password: string): void {
      const score = this._computePasswordScore(password);
      const bars = this._dom.query('#strengthMeter .strength-bars');
      if (bars) bars.className = 'strength-bars' + (score ? ` f${score}` : '');
      this._dom.setText('strengthMeterText', STRENGTH_LABELS[score]);
    }

    private _computePasswordScore(password: string): number {
      if (!password) return 0;
      let score = 0;
      if (password.length >= 8) score += 1;
      if (password.length >= 12) score += 1;
      if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score += 1;
      if (/[0-9]/.test(password) || /[^A-Za-z0-9]/.test(password)) score += 1;
      return score;
    }

    private _bindVaultActions(): void {
      this._dom.byId('btnVaultSetup')!.onclick = () => this._setupVault();
      this._dom.byId('btnVaultUnlock')!.onclick = () => this._unlockVault();
      this._dom.byId('btnVaultLock')!.onclick = () => this._lockVault();
      this._dom.byId('btnVaultChangePassword')!.onclick = () => this._changePassword();
      this._dom.byId('btnVaultExportKey')!.onclick = () => this._exportKey();
    }

    private _showCardError(cardId: string, message: string): void {
      this._toast.show(message, true);
      this._dom.showInlineError(this._dom.byId(cardId), message);
    }

    private _isRememberChecked(chkId: string): boolean {
      const chk = this._dom.byId<HTMLInputElement>(chkId);
      return !!(chk && !chk.disabled && chk.checked);
    }

    private async _setupVault(): Promise<void> {
      const password = this._dom.byId<HTMLInputElement>('inpVaultCreatePassword')!.value;
      const confirm = this._dom.byId<HTMLInputElement>('inpVaultCreateConfirm')!.value;
      if (!password) return this._showCardError('cardCreateVault', 'Informe uma senha mestra.');
      if (password.length < 8) return this._showCardError('cardCreateVault', 'A senha mestra deve ter pelo menos 8 caracteres.');
      if (password !== confirm) {
        this._dom.clearInputs('inpVaultCreateConfirm');
        return this._showCardError('cardCreateVault', 'A confirmação da senha mestra não confere.');
      }
      try {
        const res = await this._ipc.call(this._dom.byId('btnVaultSetup'), 'vaultConfigurar', {
          password,
          remember: this._isRememberChecked('chkVaultCreateRemember'),
        });
        if (res) this._toast.show('Cofre configurado e desbloqueado.');
      } finally {
        this._dom.clearInputs('inpVaultCreatePassword', 'inpVaultCreateConfirm');
      }
    }

    private async _unlockVault(): Promise<void> {
      const password = this._dom.byId<HTMLInputElement>('inpVaultUnlockPassword')!.value;
      if (!password) return this._showCardError('cardUnlockVault', 'Informe a senha mestra para desbloquear.');
      try {
        const res = await this._ipc.call(this._dom.byId('btnVaultUnlock'), 'vaultDesbloquear', {
          password,
          remember: this._isRememberChecked('chkVaultUnlockRemember'),
        });
        if (res) this._toast.show('Cofre desbloqueado.');
      } finally {
        this._dom.clearInputs('inpVaultUnlockPassword');
      }
    }

    private async _lockVault(): Promise<void> {
      const res = await this._ipc.call(this._dom.byId('btnVaultLock'), 'vaultBloquear');
      this.resetAll();
      if (res) this._toast.show('Cofre bloqueado.');
    }

    private async _changePassword(): Promise<void> {
      const currentPassword = this._dom.byId<HTMLInputElement>('inpVaultCurrentPassword')!.value;
      const newPassword = this._dom.byId<HTMLInputElement>('inpVaultChangeNew')!.value;
      const confirm = this._dom.byId<HTMLInputElement>('inpVaultChangeConfirm')!.value;
      if (!currentPassword) return this._showCardError('cardVaultOptions', 'Informe a senha mestra atual.');
      if (!newPassword || newPassword.length < 8) return this._showCardError('cardVaultOptions', 'A nova senha mestra deve ter pelo menos 8 caracteres.');
      if (newPassword !== confirm) {
        this._dom.clearInputs('inpVaultChangeNew', 'inpVaultChangeConfirm');
        return this._showCardError('cardVaultOptions', 'A confirmação da nova senha não confere.');
      }
      try {
        const res = await this._ipc.call(this._dom.byId('btnVaultChangePassword'), 'vaultTrocarSenha', {
          currentPassword,
          newPassword,
          remember: this._isRememberChecked('chkVaultChangeRemember'),
        });
        if (res) this._toast.show('Senha mestra alterada.');
      } finally {
        this._dom.clearInputs('inpVaultCurrentPassword', 'inpVaultChangeNew', 'inpVaultChangeConfirm');
      }
    }

    private async _exportKey(): Promise<void> {
      const exportPassword = this._dom.byId<HTMLInputElement>('inpVaultExportPassword')!.value;
      try {
        const res = await this._ipc.call<ExportKeyResult>(this._dom.byId('btnVaultExportKey'), 'vaultExportarChave', { exportPassword });
        if (!res || res.cancelled) return;
        this._toast.show(res.encrypted ? `Chave protegida exportada em ${res.fileName}.` : `Chave exportada em ${res.fileName} (sem senha).`);
      } finally {
        this._dom.clearInputs('inpVaultExportPassword');
      }
    }

    private _bindImportFlows(): void {
      const configs = [
        { cardId: 'cardCreateVault', openBtnId: 'btnVaultImportCreate', boxId: 'boxImportCreate', inputId: 'inpImportPasswordCreate', confirmBtnId: 'btnConfirmImportCreate', cancelBtnId: 'btnCancelImportCreate', rememberChkId: 'chkVaultCreateRemember' },
        { cardId: 'cardUnlockVault', openBtnId: 'btnVaultImportUnlock', boxId: 'boxImportUnlock', inputId: 'inpImportPasswordUnlock', confirmBtnId: 'btnConfirmImportUnlock', cancelBtnId: 'btnCancelImportUnlock', rememberChkId: 'chkVaultUnlockRemember' },
        { cardId: 'cardVaultOptions', openBtnId: 'btnVaultImportOptions', boxId: 'boxImportOptions', inputId: 'inpImportPasswordOptions', confirmBtnId: 'btnConfirmImportOptions', cancelBtnId: 'btnCancelImportOptions', rememberChkId: 'chkVaultImportOptionsRemember' },
      ];
      for (const cfg of configs) {
        const flow = new KeyImportFlow(cfg, { dom: this._dom, ipc: this._ipc, toast: this._toast, onBeforeOpen: () => this.closeImportFlows() });
        flow.bind();
        this._importFlows.push(flow);
      }
    }

    private _bindEnterShortcuts(): void {
      const pairs = [
        ['inpVaultCreateConfirm', 'btnVaultSetup'],
        ['inpVaultUnlockPassword', 'btnVaultUnlock'],
        ['inpVaultChangeConfirm', 'btnVaultChangePassword'],
      ];
      for (const [inputId, btnId] of pairs) {
        this._bindEnter(inputId, btnId);
      }
    }

    private _bindEnter(inputId: string, btnId: string): void {
      const el = this._dom.byId<HTMLInputElement>(inputId);
      if (!el) return;
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this._dom.byId(btnId)!.click();
      });
    }
  }
}