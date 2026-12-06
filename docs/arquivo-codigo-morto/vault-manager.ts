'use strict';
// Cryptographic vault lifecycle manager: master key in RAM, epoch invalidation,
// unlock/lock, password rotation (rekey), and TVKEY1 export/import with rollback.
import * as cryptoMod from './crypto';
import type { IndexStore } from './index-store';
import type { TelegramStorage } from './telegram';
import type { DriveServer } from './webdav/server';

function sanitizeVaultMeta(vm: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!vm || typeof vm !== 'object' || Array.isArray(vm)) return null;
  const rawSp = vm.scryptParams && typeof vm.scryptParams === 'object' ? vm.scryptParams : null;
  const sp = rawSp
    ? { N: Number((rawSp as Record<string, unknown>).N), r: Number((rawSp as Record<string, unknown>).r), p: Number((rawSp as Record<string, unknown>).p) }
    : { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
  if (!Number.isInteger(sp.N) || sp.N <= 0 || !Number.isInteger(sp.r) || sp.r <= 0 || !Number.isInteger(sp.p) || sp.p <= 0) {
    Object.assign(sp, cryptoMod.DEFAULT_SCRYPT_PARAMS);
  }
  const toStr = (v: unknown) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('base64') : '');
  const rawKc = vm.keyCheck && typeof vm.keyCheck === 'object' && !Array.isArray(vm.keyCheck) ? vm.keyCheck : null;
  const keyCheck = rawKc ? { v: rawKc.v ?? 1, iv: toStr(rawKc.iv), tag: toStr(rawKc.tag), ct: toStr(rawKc.ct) } : null;
  return {
    v: vm.v ?? 1,
    salt: toStr(vm.salt),
    scryptParams: sp,
    keyCheck,
    updatedAt: Number.isFinite(vm.updatedAt) ? vm.updatedAt : Date.now(),
  };
}

function buildVaultMeta(salt: Buffer, scryptParams: Record<string, unknown>, masterKey: Buffer): Record<string, unknown> {
  return {
    v: 1,
    salt: salt.toString('base64'),
    scryptParams,
    keyCheck: cryptoMod.createKeyCheck(masterKey),
    updatedAt: Date.now(),
  };
}

interface VaultDeps {
  getConfig(): Record<string, unknown>;
  saveConfig(cfg: Record<string, unknown>): void;
  setConfig(cfg: Record<string, unknown>): void;
  canRememberKey: boolean;
  index: IndexStore;
  hasPeer(): boolean;
  backupNow(): Promise<void>;
  log(...args: unknown[]): void;
  emit(): void;
  onPostUnlock(): Promise<void>;
  audit(type: string, detail: string, meta?: Record<string, unknown>): void;
  getVaultState(): Record<string, unknown>;
  writeBaseIndex(data: Record<string, unknown>): void;
  triggerAutoMount(): Promise<void>;
  onLockUnmount(): Promise<void>;
  hasActiveTransfers(): boolean;
  onUnlockedConnected(): void;
}

class VaultManager {
  deps: VaultDeps;
  masterKey: Buffer | null;
  vaultEpoch: number;
  pendingRememberedKey: Buffer | null;
  remoteLockedIndex: Record<string, unknown> | null;

  constructor(deps: VaultDeps) {
    this.deps = deps;
    this.masterKey = null;
    this.vaultEpoch = 1;
    this.pendingRememberedKey = null;
    this.remoteLockedIndex = null;
  }

  status() {
    if (this.masterKey) return 'desbloqueado';
    const cfg = this.deps.getConfig();
    if (this.remoteLockedIndex || this.deps.index.meta.vault || cfg.vault) return 'bloqueado';
    return 'sem-cofre';
  }

  clearKeys() {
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
      const vaultMeta = this.deps.index.meta.vault || cfg.vault;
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
    const vm = this.deps.index.meta.vault;
    if (vm && vm.keyCheck && cryptoMod.verifyMasterKey(this.pendingRememberedKey, vm.keyCheck)) {
      this.masterKey = this.pendingRememberedKey;
    } else {
      this.pendingRememberedKey.fill(0);
      delete cfg.masterKey;
    }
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

  async configure({ password, remember } = {}) {
    if (this.status() !== 'sem-cofre') throw new Error('O cofre já está configurado.');
    if (typeof password !== 'string' || password.length === 0) throw new Error('Informe uma senha mestra não vazia.');
    const salt = cryptoMod.generateSalt();
    const scryptParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
    const masterKey = await cryptoMod.deriveMasterKey(password, salt, scryptParams);
    const vaultMeta = buildVaultMeta(salt, scryptParams, masterKey);
    const cfg = this.deps.getConfig();
    this.deps.index.meta.vault = vaultMeta;
    cfg.vault = vaultMeta;
    this.masterKey = masterKey;
    this._applyRememberOption(masterKey, !!remember);
    this.deps.saveConfig(cfg);
    this.deps.index.changed();
    this.deps.index.saveNow();
    if (this.deps.hasPeer()) this.deps.backupNow().catch((e) => this.deps.log('Backup inicial do cofre falhou:', e.message));
    this.deps.audit('VAULT_CONFIG', 'Cofre configurado e desbloqueado');
    this.deps.log('Cofre configurado e desbloqueado.');
    this.deps.emit();
    await this.deps.onPostUnlock();
    return this.deps.getVaultState();
  }

  async _unlockRemoteLocked(password: string, remember?: boolean): Promise<Record<string, unknown>> {
    const remote = this.remoteLockedIndex;
    const cfg = this.deps.getConfig();
    const kdf = remote.kdf || cfg.vault || this.deps.index.meta.vault;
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
    const data = this._decryptRemoteIndexOrFail(candidate, remote.rawBuf);
    this._swapMasterKey(candidate);
    this.remoteLockedIndex = null;
    this.deps.index.fromJSON(data);
    this.deps.index.saveNow();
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

  _decryptRemoteIndexOrFail(candidate, rawBuf) {
    let data;
    try {
      data = cryptoMod.decryptIndexPayload(candidate, rawBuf);
    } catch {
      candidate.fill(0);
      throw new Error('Senha mestra incorreta.');
    }
    if (data.meta?.vault?.keyCheck && !cryptoMod.verifyMasterKey(candidate, data.meta.vault.keyCheck)) {
      candidate.fill(0);
      throw new Error('Falha na verificação da chave mestra.');
    }
    return data;
  }

  async unlock({ password, remember } = {}) {
    if (typeof password !== 'string' || password.length === 0) throw new Error('Informe a senha mestra.');
    if (this.remoteLockedIndex) return this._unlockRemoteLocked(password, remember);
    const cfg = this.deps.getConfig();
    const vaultMeta = this.deps.index.meta.vault || cfg.vault;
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
    this.deps.audit('VAULT_UNLOCK', 'Cofre desbloqueado');
    this.deps.log('Cofre desbloqueado.');
    this.deps.emit();
    await this.deps.onPostUnlock();
    return this.deps.getVaultState();
  }

  async lock() {
    this.clearKeys();
    await this.deps.onLockUnmount();
    this.deps.saveConfig(this.deps.getConfig());
    this.deps.audit('VAULT_LOCK', 'Cofre bloqueado');
    this.deps.log('Cofre bloqueado.');
    this.deps.emit();
    return this.deps.getVaultState();
  }

  _rewrapAllFileKeys(oldKey, newKey) {
    const rewrapped = [];
    for (const [key, node] of this.deps.index.nodes.entries()) {
      if (node.type !== 'file' || !node.wrappedKey) continue;
      const fileKey = cryptoMod.unwrapFileKey(oldKey, node.wrappedKey, node.fileId);
      try {
        rewrapped.push([key, cryptoMod.wrapFileKey(newKey, fileKey, node.fileId)]);
      } finally {
        fileKey.fill(0);
      }
    }
    return rewrapped;
  }

  _validateChangePasswordInputs(currentPassword, newPassword) {
    if (this.deps.hasActiveTransfers()) {
      throw new Error('Há transferências em andamento. Aguarde concluir antes de trocar a senha mestra.');
    }
    if (this.remoteLockedIndex) throw new Error('Desbloqueie o cofre antes de trocar a senha mestra.');
    const vaultMeta = this.deps.index.meta.vault || this.deps.getConfig().vault;
    if (!vaultMeta || !vaultMeta.salt || !vaultMeta.keyCheck) throw new Error('Cofre ainda não configurado.');
    if (typeof currentPassword !== 'string' || !currentPassword.length) throw new Error('Informe a senha mestra atual.');
    if (typeof newPassword !== 'string' || !newPassword.length) throw new Error('Informe a nova senha mestra.');
    return vaultMeta;
  }

  _rollbackRekey(state, newKey) {
    if (state.committed) return;
    if (state.mutated) {
      for (const [k, oldWrapped] of state.prevWraps) {
        const node = this.deps.index.nodes.get(k);
        if (node) node.wrappedKey = oldWrapped;
      }
      this.deps.index.meta.vault = state.prevVaultMeta;
      this.deps.setConfig(state.prevConfig);
      if (state.configSaved) {
        try { this.deps.saveConfig(state.prevConfig); } catch {}
      }
    }
    if (this.masterKey !== newKey) newKey.fill(0);
  }

  async _commitRekey(oldKey, newKey, newSalt, newParams, remember, startEpoch) {
    const cfg = this.deps.getConfig();
    const state = {
      prevVaultMeta: this.deps.index.meta.vault,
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
        const node = this.deps.index.nodes.get(k);
        if (!node) continue;
        state.prevWraps.push([k, node.wrappedKey]);
        node.wrappedKey = newWrapped;
      }
      this.deps.index.meta.vault = newVaultMeta;
      cfg.vault = newVaultMeta;
      if (remember !== undefined) this._applyRememberOption(newKey, !!remember);
      if (remember === undefined && state.prevConfig.masterKey) this._applyRememberOption(newKey, true);
      this.deps.saveConfig(cfg);
      state.configSaved = true;
      this.deps.index.saveNow();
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

  async changePassword({ currentPassword, newPassword, remember } = {}) {
    const vaultMeta = this._validateChangePasswordInputs(currentPassword, newPassword);
    const startEpoch = this.vaultEpoch;
    const oldKey = await cryptoMod.deriveMasterKey(
      currentPassword,
      Buffer.from(vaultMeta.salt, 'base64'),
      vaultMeta.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS
    );
    try {
      if (this.vaultEpoch !== startEpoch) throw new Error('Operação cancelada: o cofre foi bloqueado.');
      if (!cryptoMod.verifyMasterKey(oldKey, vaultMeta.keyCheck)) throw new Error('Senha mestra atual incorreta.');
      const newSalt = cryptoMod.generateSalt();
      const newParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
      const newKey = await cryptoMod.deriveMasterKey(newPassword, newSalt, newParams);
      return await this._commitRekey(oldKey, newKey, newSalt, newParams, remember, startEpoch);
    } finally {
      oldKey.fill(0);
    }
  }

  async exportPayload(exportPassword) {
    if (!this.masterKey) throw new Error('Desbloqueie o cofre antes de exportar a chave.');
    const vaultMeta = this.deps.index.meta.vault || this.deps.getConfig().vault;
    if (!vaultMeta || !vaultMeta.keyCheck) throw new Error('Cofre ainda não configurado.');
    const epochBefore = this.vaultEpoch;
    const keyCopy = Buffer.from(this.masterKey);
    try {
      const json = await cryptoMod.exportVaultKeyPayload(keyCopy, vaultMeta, exportPassword);
      if (this.vaultEpoch !== epochBefore || !this.masterKey) {
        throw new Error('Exportação cancelada: o cofre foi bloqueado durante a operação.');
      }
      return { json, encrypted: typeof exportPassword === 'string' && exportPassword.length > 0 };
    } finally {
      keyCopy.fill(0);
    }
  }

  _resolveImportedVaultMeta(imported, importedKey) {
    const validExisting = imported.vault
      && typeof imported.vault.salt === 'string'
      && imported.vault.salt.length > 0
      && imported.vault.keyCheck
      && cryptoMod.verifyMasterKey(importedKey, imported.vault.keyCheck);
    if (validExisting) return sanitizeVaultMeta(imported.vault);
    return sanitizeVaultMeta(buildVaultMeta(cryptoMod.generateSalt(), { ...cryptoMod.DEFAULT_SCRYPT_PARAMS }, importedKey));
  }

  async _importIntoRemoteLocked(imported, importedKey, remember, tx) {
    const remote = this.remoteLockedIndex;
    let data;
    try {
      data = cryptoMod.decryptIndexPayload(importedKey, remote.rawBuf);
    } catch {
      throw new Error('A chave importada não decifra o índice remoto deste cofre.');
    }
    if (data.meta?.vault?.keyCheck && !cryptoMod.verifyMasterKey(importedKey, data.meta.vault.keyCheck)) {
      throw new Error('A chave importada não corresponde ao verificador do cofre.');
    }
    const rawVaultMeta = data.meta?.vault || imported.vault;
    const vaultMeta = rawVaultMeta ? sanitizeVaultMeta(rawVaultMeta) : null;
    if (vaultMeta) data = { ...data, meta: { ...(data.meta || {}), vault: vaultMeta } };
    const cfg = this.deps.getConfig();
    tx.configMutated = true;
    cfg.lastBackupMsgId = remote.msgId;
    if (vaultMeta) cfg.vault = vaultMeta;
    this._applyRememberOption(importedKey, remember);
    this.deps.saveConfig(cfg);
    tx.configSaved = true;
    tx.indexMutated = true;
    this.deps.index.fromJSON(data);
    this.deps.index.saveNow();
    this.deps.writeBaseIndex(data);
    this._swapMasterKey(importedKey);
    this.remoteLockedIndex = null;
    tx.committed = true;
    this.deps.log(`Chave importada, cofre desbloqueado e índice restaurado (${this.deps.index.stats().files} arquivos).`);
    this.deps.emit();
    await this.deps.triggerAutoMount();
    return this.deps.getVaultState();
  }

  async _importIntoExistingVault(importedKey, remember, tx) {
    const cfg = this.deps.getConfig();
    const vaultMeta = this.deps.index.meta.vault || cfg.vault;
    if (!vaultMeta || !vaultMeta.keyCheck || !cryptoMod.verifyMasterKey(importedKey, vaultMeta.keyCheck)) {
      throw new Error('A chave importada não corresponde a este cofre.');
    }
    tx.configMutated = true;
    this._applyRememberOption(importedKey, remember);
    this.deps.saveConfig(cfg);
    tx.configSaved = true;
    this._swapMasterKey(importedKey);
    tx.committed = true;
    this.deps.log('Cofre desbloqueado via chave importada.');
    this.deps.emit();
    this.deps.onUnlockedConnected();
    return this.deps.getVaultState();
  }

  async _importIntoFreshVault(imported, importedKey, remember, tx) {
    const vaultMeta = this._resolveImportedVaultMeta(imported, importedKey);
    const cfg = this.deps.getConfig();
    tx.configMutated = true;
    cfg.vault = vaultMeta;
    this._applyRememberOption(importedKey, !!remember);
    this.deps.saveConfig(cfg);
    tx.configSaved = true;
    tx.indexMutated = true;
    this.deps.index.meta.vault = vaultMeta;
    this.deps.index.rev++;
    this.deps.index.saveNow();
    this._swapMasterKey(importedKey);
    tx.committed = true;
    if (this.deps.index.onChange) this.deps.index.onChange();
    if (this.deps.hasPeer()) this.deps.backupNow().catch((e) => this.deps.log('Backup após importação falhou:', e.message));
    this.deps.audit('KEY_IMPORT', 'Cofre configurado e desbloqueado via chave importada');
    this.deps.log('Cofre configurado e desbloqueado via chave importada.');
    this.deps.emit();
    await this.deps.triggerAutoMount();
    return this.deps.getVaultState();
  }

  _rollbackImport(tx, importedKey) {
    if (tx.committed) return;
    if (tx.indexMutated) this.deps.index.fromJSON(tx.prevIndexJson);
    if (tx.configMutated) {
      this.deps.setConfig(tx.prevConfig);
      if (tx.configSaved) {
        try { this.deps.saveConfig(tx.prevConfig); } catch {}
      }
    }
    if (this.masterKey !== importedKey) importedKey.fill(0);
  }

  async importPayload({ rawText, exportPassword, remember } = {}) {
    if (!rawText || (typeof rawText !== 'string' && !Buffer.isBuffer(rawText))) {
      throw new Error('Conteúdo de chave inválido.');
    }
    const epochBefore = this.vaultEpoch;
    const imported = await cryptoMod.importVaultKeyPayload(rawText, exportPassword);
    const importedKey = imported.masterKey;
    const tx = {
      prevConfig: { ...this.deps.getConfig() },
      prevIndexJson: this.deps.index.toJSON(),
      indexMutated: false,
      configMutated: false,
      configSaved: false,
      committed: false,
    };
    try {
      if (this.vaultEpoch !== epochBefore) throw new Error('Importação cancelada: o estado do cofre mudou durante a operação.');
      if (this.remoteLockedIndex) return await this._importIntoRemoteLocked(imported, importedKey, remember, tx);
      if (this.status() !== 'sem-cofre') return await this._importIntoExistingVault(importedKey, remember, tx);
      return await this._importIntoFreshVault(imported, importedKey, remember, tx);
    } catch (e) {
      this._rollbackImport(tx, importedKey);
      throw e;
    }
  }
}

module.exports = { VaultManager, sanitizeVaultMeta };
