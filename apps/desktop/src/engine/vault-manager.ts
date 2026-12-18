'use strict';
// Cryptographic vault lifecycle manager: master key in RAM, epoch invalidation,
// unlock/lock, password rotation (rekey), and TVKEY1 export/import with rollback.
import * as cryptoMod from '../crypto';
import type { VaultMeta, EncryptedEnvelope, ImportedVaultKey } from '../crypto';
import type { IndexStore, IndexJson } from '../index-store';
import type { TelegramStorage } from '../telegram';
import type { EngineConfig } from './engine-types';
import {
  type RemoteLockedIndex,
  type VaultState,
  type RekeyState,
  type ImportTransaction,
  sanitizeVaultMeta,
  buildVaultMeta,
  readKdf,
  rewrapAllFileKeys,
  resolveImportedVaultMeta,
} from './vault-key-ops';
import {
  exportVaultPayload,
  importIntoRemoteLocked,
  importIntoExistingVault,
  importIntoFreshVault,
  rollbackVaultImport,
  importVaultPayload,
} from './vault-import-export';

export { type RemoteLockedIndex, type VaultState, sanitizeVaultMeta };

export interface VaultManagerDeps {
  index: IndexStore;
  canRememberKey: boolean;
  getConfig: () => EngineConfig;
  setConfig: (cfg: EngineConfig) => void;
  saveConfig: (cfg: EngineConfig) => void;
  log: (...args: unknown[]) => void;
  emit: () => void;
  audit: (type: string, detail: unknown, meta: Record<string, unknown>) => void;
  backupNow: () => Promise<void>;
  hasPeer: () => boolean;
  hasActiveTransfers: () => boolean;
  writeBaseIndex: (data: IndexJson) => void;
  triggerAutoMount: () => Promise<void>;
  getVaultState: () => Record<string, unknown>;
  onPostUnlock: () => Promise<void>;
  onUnlockedConnected: () => void;
  onLockUnmount: () => Promise<void>;
}

export class VaultManager {
  readonly deps: VaultManagerDeps;
  masterKey: Buffer | null;
  vaultEpoch: number;
  pendingRememberedKey: Buffer | null;
  remoteLockedIndex: RemoteLockedIndex | null;

  constructor(deps: VaultManagerDeps) {
    this.deps = deps;
    this.masterKey = null;
    this.vaultEpoch = 1;
    this.pendingRememberedKey = null;
    this.remoteLockedIndex = null;
  }

  status(): string {
    if (this.masterKey) return 'desbloqueado';
    const cfg = this.deps.getConfig();
    if (this.remoteLockedIndex || this.deps.index.liveMeta().vault || cfg.vault) return 'bloqueado';
    return 'sem-cofre';
  }

  clearKeys(): void {
    this.vaultEpoch++;
    if (this.masterKey) { this.masterKey.fill(0); this.masterKey = null; }
    if (this.pendingRememberedKey) { this.pendingRememberedKey.fill(0); this.pendingRememberedKey = null; }
    delete this.deps.getConfig().masterKey;
  }

  initRemembered(): void {
    const cfg = this.deps.getConfig();
    if (!cfg.masterKey) return;
    try {
      const candidate = Buffer.from(String(cfg.masterKey), 'base64');
      if (candidate.length !== cryptoMod.KEY_SIZE) {
        candidate.fill(0);
        delete cfg.masterKey;
        return;
      }
      const vaultMeta = this.deps.index.liveMeta().vault || cfg.vault;
      if (!vaultMeta || !vaultMeta.keyCheck) {
        this.pendingRememberedKey = candidate;
        return;
      }
      if (cryptoMod.verifyMasterKey(candidate, vaultMeta.keyCheck)) {
        this.masterKey = candidate;
        return;
      }
      candidate.fill(0);
      delete cfg.masterKey;
      this.deps.saveConfig(cfg);
    } catch {
      delete cfg.masterKey;
    }
  }

  resolvePendingRememberedKey(): void {
    if (!this.pendingRememberedKey || this.masterKey) return;
    const cfg = this.deps.getConfig();
    const vm = this.deps.index.liveMeta().vault;
    if (vm && vm.keyCheck && cryptoMod.verifyMasterKey(this.pendingRememberedKey, vm.keyCheck)) {
      this.masterKey = this.pendingRememberedKey;
      this.pendingRememberedKey = null;
      return;
    }
    this.pendingRememberedKey.fill(0);
    delete cfg.masterKey;
    this.pendingRememberedKey = null;
  }

  _applyRememberOption(masterKey: Buffer, remember?: boolean): void {
    if (remember === undefined) return;
    const cfg = this.deps.getConfig();
    if (!remember) {
      delete cfg.masterKey;
      return;
    }
    if (!this.deps.canRememberKey) {
      throw new Error('Armazenamento seguro (DPAPI) indisponível neste ambiente para lembrar a chave.');
    }
    cfg.masterKey = masterKey.toString('base64');
  }

  _swapMasterKey(nextKey: Buffer): void {
    const prev = this.masterKey;
    this.masterKey = nextKey;
    if (prev && prev !== nextKey) prev.fill(0);
  }

  async configure({ password, remember }: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> {
    if (this.status() !== 'sem-cofre') throw new Error('O cofre já está configurado.');
    if (typeof password !== 'string' || password.length === 0) throw new Error('Informe uma senha mestra não vazia.');
    const salt = cryptoMod.generateSalt();
    const scryptParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
    const masterKey = await cryptoMod.deriveMasterKey(password, salt, scryptParams);
    const vaultMeta = buildVaultMeta(salt, scryptParams, masterKey);
    const cfg = this.deps.getConfig();
    this.deps.index.liveMeta().vault = vaultMeta;
    cfg.vault = vaultMeta;
    this.masterKey = masterKey;
    this._applyRememberOption(masterKey, !!remember);
    this.deps.saveConfig(cfg);
    this.deps.index.changed();
    this.deps.index.saveNow();
    await this.deps.index.flushSave(); // P1-2: vault local persistido antes do backupNow
    if (this.deps.hasPeer()) this.deps.backupNow().catch((e) => this.deps.log('Backup inicial do cofre falhou:', (e as Error).message));
    this.deps.audit('VAULT_CONFIG', 'Cofre configurado e desbloqueado', {});
    this.deps.log('Cofre configurado e desbloqueado.');
    this.deps.emit();
    await this.deps.onPostUnlock();
    return this.deps.getVaultState();
  }

  async _unlockRemoteLocked(password: string, remember?: boolean): Promise<Record<string, unknown>> {
    const remote = this.remoteLockedIndex;
    if (!remote) throw new Error('Nenhum índice remoto bloqueado.');
    const cfg = this.deps.getConfig();
    const kdf = readKdf(remote.kdf) || cfg.vault || this.deps.index.liveMeta().vault;
    if (!kdf || !kdf.salt) throw new Error('Parâmetros KDF do índice remoto não encontrados.');
    const epochBefore = this.vaultEpoch;
    const candidate = await cryptoMod.deriveMasterKey(
      password,
      Buffer.from(kdf.salt, 'base64'),
      kdf.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS
    );
    if (this.vaultEpoch !== epochBefore) {
      candidate.fill(0);
      throw new Error('Desbloqueio cancelado: o cofre foi bloqueado durante a operação.');
    }
    const data = await this._decryptRemoteIndexOrFail(candidate, remote.rawBuf);
    this._swapMasterKey(candidate);
    this.remoteLockedIndex = null;
    this.deps.index.fromJSON(data);
    this.deps.index.saveNow();
    await this.deps.index.flushSave(); // P1-2
    this.deps.writeBaseIndex(data);
    cfg.lastBackupMsgId = remote.msgId;
    if (data.meta?.vault) cfg.vault = data.meta.vault;
    this._applyRememberOption(candidate, remember);
    this.deps.saveConfig(cfg);
    this.deps.log(`Cofre desbloqueado e índice restaurado (${this.deps.index.stats().files} arquivos).`);
    this.deps.emit();
    await this.deps.triggerAutoMount();
    return this.deps.getVaultState();
  }

  async _decryptRemoteIndexOrFail(candidate: Buffer, rawBuf: Buffer): Promise<IndexJson> {
    let data: IndexJson;
    try {
      data = (await cryptoMod.decryptIndexPayloadAsync(candidate, rawBuf)) as IndexJson;
    } catch {
      candidate.fill(0);
      throw new Error('Senha mestra incorreta.');
    }
    const keyCheck = data.meta?.vault?.keyCheck;
    if (keyCheck && !cryptoMod.verifyMasterKey(candidate, keyCheck)) {
      candidate.fill(0);
      throw new Error('Falha na verificação da chave mestra.');
    }
    return data;
  }

  async unlock({ password, remember }: { password?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> {
    if (typeof password !== 'string' || password.length === 0) throw new Error('Informe a senha mestra.');
    if (this.remoteLockedIndex) return this._unlockRemoteLocked(password, remember);
    const cfg = this.deps.getConfig();
    const vaultMeta = this.deps.index.liveMeta().vault || cfg.vault;
    if (!vaultMeta || !vaultMeta.salt || !vaultMeta.keyCheck) throw new Error('Cofre ainda não configurado.');
    const epochBefore = this.vaultEpoch;
    const candidate = await cryptoMod.deriveMasterKey(
      password,
      Buffer.from(vaultMeta.salt, 'base64'),
      vaultMeta.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS
    );
    if (this.vaultEpoch !== epochBefore) {
      candidate.fill(0);
      throw new Error('Desbloqueio cancelado: o cofre foi bloqueado durante a operação.');
    }
    if (!cryptoMod.verifyMasterKey(candidate, vaultMeta.keyCheck)) {
      candidate.fill(0);
      throw new Error('Senha mestra incorreta.');
    }
    this._swapMasterKey(candidate);
    this._applyRememberOption(candidate, remember);
    this.deps.saveConfig(cfg);
    this.deps.audit('VAULT_UNLOCK', 'Cofre desbloqueado', {});
    this.deps.log('Cofre desbloqueado.');
    this.deps.emit();
    await this.deps.onPostUnlock();
    return this.deps.getVaultState();
  }

  async lock(): Promise<Record<string, unknown>> {
    this.clearKeys();
    await this.deps.onLockUnmount();
    this.deps.saveConfig(this.deps.getConfig());
    this.deps.audit('VAULT_LOCK', 'Cofre bloqueado', {});
    this.deps.log('Cofre bloqueado.');
    this.deps.emit();
    return this.deps.getVaultState();
  }

  _rewrapAllFileKeys(oldKey: Buffer, newKey: Buffer): [string, EncryptedEnvelope][] {
    return rewrapAllFileKeys(this.deps.index, oldKey, newKey);
  }

  _validateChangePasswordInputs(currentPassword: string, newPassword: string): VaultMeta {
    if (this.deps.hasActiveTransfers()) {
      throw new Error('Há transferências em andamento. Aguarde concluir antes de trocar a senha mestra.');
    }
    if (this.remoteLockedIndex) throw new Error('Desbloqueie o cofre antes de trocar a senha mestra.');
    const vaultMeta = this.deps.index.liveMeta().vault || this.deps.getConfig().vault;
    if (!vaultMeta || !vaultMeta.salt || !vaultMeta.keyCheck) throw new Error('Cofre ainda não configurado.');
    if (typeof currentPassword !== 'string' || !currentPassword.length) throw new Error('Informe a senha mestra atual.');
    if (typeof newPassword !== 'string' || !newPassword.length) throw new Error('Informe a nova senha mestra.');
    return vaultMeta;
  }

  _rollbackRekey(state: RekeyState, newKey: Buffer): void {
    if (state.committed) return;
    if (state.mutated) {
      for (const [k, oldWrapped] of state.prevWraps) {
        const node = this.deps.index.getNode(k);
        if (node) (node as Record<string, unknown>).wrappedKey = oldWrapped;
      }
      this.deps.index.liveMeta().vault = state.prevVaultMeta;
      this.deps.setConfig(state.prevConfig);
      if (state.configSaved) {
        try { this.deps.saveConfig(state.prevConfig); } catch {}
      }
    }
    if (this.masterKey !== newKey) newKey.fill(0);
  }

  async _commitRekey(
    oldKey: Buffer,
    newKey: Buffer,
    newSalt: Buffer,
    newParams: Record<string, unknown>,
    remember: boolean | undefined,
    startEpoch: number,
  ): Promise<Record<string, unknown>> {
    const cfg = this.deps.getConfig();
    const state: RekeyState = {
      prevVaultMeta: this.deps.index.liveMeta().vault,
      prevConfig: { ...cfg },
      prevWraps: [],
      mutated: false,
      configSaved: false,
      committed: false,
    };
    try {
      if (this.vaultEpoch !== startEpoch) throw new Error('Operação cancelada: o cofre foi bloqueado.');
      if (this.deps.hasActiveTransfers()) throw new Error('Há transferências em andamento. Aguarde concluir antes de trocar a senha mestra.');
      const rewrapped = this._rewrapAllFileKeys(oldKey, newKey);
      const newVaultMeta = buildVaultMeta(newSalt, newParams, newKey);
      state.mutated = true;
      for (const [k, newWrapped] of rewrapped) {
        const node = this.deps.index.getNode(k);
        if (!node) continue;
        state.prevWraps.push([k, node.wrappedKey as EncryptedEnvelope]);
        node.wrappedKey = newWrapped;
      }
      this.deps.index.liveMeta().vault = newVaultMeta;
      cfg.vault = newVaultMeta;
      if (remember !== undefined) this._applyRememberOption(newKey, !!remember);
      if (remember === undefined && state.prevConfig.masterKey) this._applyRememberOption(newKey, true);
      this.deps.saveConfig(cfg);
      state.configSaved = true;
      this.deps.index.saveNow();
      await this.deps.index.flushSave(); // P1-2: rewrap persistido antes do backupNow
      this.vaultEpoch++;
      this._swapMasterKey(newKey);
      state.committed = true;
      this.deps.index.changed();
      if (this.deps.hasPeer()) await this.deps.backupNow();
      this.deps.audit('VAULT_REKEY', `Senha mestra alterada (${rewrapped.length} chave(s))`, { rewrapped: rewrapped.length });
      this.deps.log(`Senha mestra alterada (${rewrapped.length} chave(s) de arquivo re-embrulhada(s)).`);
      this.deps.emit();
      return this.deps.getVaultState();
    } catch (e) {
      this._rollbackRekey(state, newKey);
      throw e;
    }
  }

  async changePassword({ currentPassword, newPassword, remember }: { currentPassword?: string; newPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> {
    const vaultMeta = this._validateChangePasswordInputs(currentPassword!, newPassword!);
    const startEpoch = this.vaultEpoch;
    const oldKey = await cryptoMod.deriveMasterKey(
      currentPassword!,
      Buffer.from(vaultMeta.salt, 'base64'),
      vaultMeta.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS
    );
    try {
      if (this.vaultEpoch !== startEpoch) throw new Error('Operação cancelada: o cofre foi bloqueado.');
      if (!cryptoMod.verifyMasterKey(oldKey, vaultMeta.keyCheck)) throw new Error('Senha mestra atual incorreta.');
      const newSalt = cryptoMod.generateSalt();
      const newParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
      const newKey = await cryptoMod.deriveMasterKey(newPassword!, newSalt, newParams);
      return await this._commitRekey(oldKey, newKey, newSalt, newParams, remember, startEpoch);
    } finally {
      oldKey.fill(0);
    }
  }

  async exportPayload(exportPassword?: string): Promise<{ json: string; encrypted: boolean }> {
    return exportVaultPayload(this, exportPassword);
  }

  _resolveImportedVaultMeta(imported: ImportedVaultKey, importedKey: Buffer): VaultMeta | null {
    return resolveImportedVaultMeta(imported, importedKey);
  }

  async _importIntoRemoteLocked(
    imported: ImportedVaultKey,
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    return importIntoRemoteLocked(this, imported, importedKey, remember, tx);
  }

  async _importIntoExistingVault(
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    return importIntoExistingVault(this, importedKey, remember, tx);
  }

  async _importIntoFreshVault(
    imported: ImportedVaultKey,
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    return importIntoFreshVault(this, imported, importedKey, remember, tx);
  }

  _rollbackImport(tx: ImportTransaction, importedKey: Buffer): void {
    rollbackVaultImport(this, tx, importedKey);
  }

  async importPayload(opts: { rawText?: string | Buffer; exportPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> {
    return importVaultPayload(this, opts);
  }
}