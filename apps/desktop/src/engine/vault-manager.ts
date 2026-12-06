'use strict';
// Cryptographic vault lifecycle manager: master key in RAM, epoch invalidation,
// unlock/lock, password rotation (rekey), and TVKEY1 export/import with rollback.
import * as cryptoMod from '../crypto';
import type { VaultMeta, EncryptedEnvelope, ImportedVaultKey } from '../crypto';
import type { IndexStore, IndexJson } from '../index-store';
import type { TelegramStorage } from '../telegram';
import type { EngineConfig } from './engine-types';

/** A remote index that arrived encrypted while the vault was locked. */
export interface RemoteLockedIndex {
  msgId: number;
  rawBuf: Buffer;
  kdf?: unknown;
  [key: string]: unknown;
}

function sanitizeVaultMeta(vm: unknown): VaultMeta | null {
  if (!vm || typeof vm !== 'object' || Array.isArray(vm)) return null;
  const rawSp = (vm as Record<string, unknown>).scryptParams;
  const sp = rawSp && typeof rawSp === 'object' && !Array.isArray(rawSp) ? rawSp as Record<string, unknown> : null;
  const scryptParams = sp
    ? { N: Number(sp.N), r: Number(sp.r), p: Number(sp.p) }
    : { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
  if (!Number.isInteger(scryptParams.N) || scryptParams.N <= 0 || !Number.isInteger(scryptParams.r) || scryptParams.r <= 0 || !Number.isInteger(scryptParams.p) || scryptParams.p <= 0) {
    Object.assign(scryptParams, cryptoMod.DEFAULT_SCRYPT_PARAMS);
  }
  const toStr = (v: unknown): string => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('base64') : '');
  const rawKc = (vm as Record<string, unknown>).keyCheck;
  const keyCheck = rawKc && typeof rawKc === 'object' && !Array.isArray(rawKc) ? {
    v: Number((rawKc as Record<string, unknown>).v ?? 1),
    iv: toStr((rawKc as Record<string, unknown>).iv),
    tag: toStr((rawKc as Record<string, unknown>).tag),
    ct: toStr((rawKc as Record<string, unknown>).ct),
  } : null;
  if (!keyCheck) return null;
  return {
    v: Number((vm as Record<string, unknown>).v ?? 1),
    salt: toStr((vm as Record<string, unknown>).salt),
    scryptParams,
    keyCheck,
    updatedAt: Number.isFinite((vm as Record<string, unknown>).updatedAt) ? Number((vm as Record<string, unknown>).updatedAt) : Date.now(),
  };
}

function buildVaultMeta(salt: Buffer, scryptParams: Record<string, unknown>, masterKey: Buffer): VaultMeta {
  const N = Number(scryptParams.N);
  const r = Number(scryptParams.r);
  const p = Number(scryptParams.p);
  return {
    v: 1,
    salt: salt.toString('base64'),
    scryptParams: { N, r, p },
    keyCheck: cryptoMod.createKeyCheck(masterKey),
    updatedAt: Date.now(),
  };
}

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

export interface VaultState {
  status: string;
  configured: boolean;
  unlocked: boolean;
  remembered: boolean;
  canRemember: boolean;
  remoteLocked: boolean;
}

export class VaultManager {
  private readonly deps: VaultManagerDeps;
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
    if (this.remoteLockedIndex || this.deps.index.meta.vault || cfg.vault) return 'bloqueado';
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
    this.deps.index.meta.vault = vaultMeta;
    cfg.vault = vaultMeta;
    this.masterKey = masterKey;
    this._applyRememberOption(masterKey, !!remember);
    this.deps.saveConfig(cfg);
    this.deps.index.changed();
    this.deps.index.saveNow();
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
    const kdf = readKdf(remote.kdf) || cfg.vault || this.deps.index.meta.vault;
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

  _decryptRemoteIndexOrFail(candidate: Buffer, rawBuf: Buffer): IndexJson {
    let data: IndexJson;
    try {
      data = cryptoMod.decryptIndexPayload(candidate, rawBuf);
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
    const rewrapped: [string, EncryptedEnvelope][] = [];
    for (const [key, node] of this.deps.index.nodes.entries()) {
      if (node.type !== 'file' || !node.wrappedKey) continue;
      const fileKey = cryptoMod.unwrapFileKey(oldKey, node.wrappedKey as EncryptedEnvelope, node.fileId as string);
      try {
        rewrapped.push([key, cryptoMod.wrapFileKey(newKey, fileKey, node.fileId as string)]);
      } finally {
        fileKey.fill(0);
      }
    }
    return rewrapped;
  }

  _validateChangePasswordInputs(currentPassword: string, newPassword: string): VaultMeta {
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

  _rollbackRekey(state: RekeyState, newKey: Buffer): void {
    if (state.committed) return;
    if (state.mutated) {
      for (const [k, oldWrapped] of state.prevWraps) {
        const node = this.deps.index.nodes.get(k);
        if (node) (node as Record<string, unknown>).wrappedKey = oldWrapped;
      }
      this.deps.index.meta.vault = state.prevVaultMeta;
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
        state.prevWraps.push([k, node.wrappedKey as EncryptedEnvelope]);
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

  _resolveImportedVaultMeta(imported: ImportedVaultKey, importedKey: Buffer): VaultMeta | null {
    const existing = imported.vault;
    const validExisting = existing
      && typeof existing.salt === 'string'
      && existing.salt.length > 0
      && existing.keyCheck
      && cryptoMod.verifyMasterKey(importedKey, existing.keyCheck);
    if (validExisting) return sanitizeVaultMeta(existing);
    return sanitizeVaultMeta(buildVaultMeta(cryptoMod.generateSalt(), { ...cryptoMod.DEFAULT_SCRYPT_PARAMS }, importedKey));
  }

  async _importIntoRemoteLocked(
    imported: ImportedVaultKey,
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    const remote = this.remoteLockedIndex;
    if (!remote) throw new Error('Nenhum índice remoto bloqueado.');
    let data: IndexJson;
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
    if (tx) tx.configMutated = true;
    cfg.lastBackupMsgId = remote.msgId;
    if (vaultMeta) cfg.vault = vaultMeta;
    this._applyRememberOption(importedKey, remember);
    this.deps.saveConfig(cfg);
    if (tx) tx.configSaved = true;
    if (tx) tx.indexMutated = true
    this.deps.index.fromJSON(data);
    this.deps.index.saveNow()
    this.deps.writeBaseIndex(data)
    this._swapMasterKey(importedKey)
    this.remoteLockedIndex = null
    if (tx) tx.committed = true
    this.deps.log(`Chave importada, cofre desbloqueado e índice restaurado (${this.deps.index.stats().files} arquivos).`)
    this.deps.emit()
    await this.deps.triggerAutoMount()
    return this.deps.getVaultState()
  }

  async _importIntoExistingVault(
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    const cfg = this.deps.getConfig()
    const vaultMeta = this.deps.index.meta.vault || cfg.vault
    if (!vaultMeta || !vaultMeta.keyCheck || !cryptoMod.verifyMasterKey(importedKey, vaultMeta.keyCheck)) {
      throw new Error('A chave importada não corresponde a este cofre.')
    }
    if (tx) tx.configMutated = true
    this._applyRememberOption(importedKey, remember)
    this.deps.saveConfig(cfg)
    if (tx) tx.configSaved = true
    this._swapMasterKey(importedKey)
    if (tx) tx.committed = true
    this.deps.log('Cofre desbloqueado via chave importada.')
    this.deps.emit()
    this.deps.onUnlockedConnected()
    return this.deps.getVaultState()
  }

  async _importIntoFreshVault(
    imported: ImportedVaultKey,
    importedKey: Buffer,
    remember?: boolean,
    tx?: ImportTransaction,
  ): Promise<Record<string, unknown>> {
    const vaultMeta = this._resolveImportedVaultMeta(imported, importedKey)
    const cfg = this.deps.getConfig()
    if (tx) tx.configMutated = true
    cfg.vault = vaultMeta
    this._applyRememberOption(importedKey, !!remember)
    this.deps.saveConfig(cfg)
    if (tx) tx.configSaved = true
    if (tx) tx.indexMutated = true
    this.deps.index.meta.vault = vaultMeta
    this.deps.index.rev++
    this.deps.index.saveNow()
    this._swapMasterKey(importedKey)
    if (tx) tx.committed = true
    if (this.deps.index.onChange) this.deps.index.onChange()
    if (this.deps.hasPeer()) this.deps.backupNow().catch((e) => this.deps.log('Backup após importação falhou:', (e as Error).message))
    this.deps.audit('KEY_IMPORT', 'Cofre configurado e desbloqueado via chave importada', {})
    this.deps.log('Cofre configurado e desbloqueado via chave importada.')
    this.deps.emit()
    await this.deps.triggerAutoMount()
    return this.deps.getVaultState()
  }

  _rollbackImport(tx: ImportTransaction, importedKey: Buffer): void {
    if (tx.committed) return
    if (tx.indexMutated) this.deps.index.fromJSON(tx.prevIndexJson)
    if (tx.configMutated) {
      this.deps.setConfig(tx.prevConfig)
      if (tx.configSaved) {
        try { this.deps.saveConfig(tx.prevConfig); } catch {}
      }
    }
    if (this.masterKey !== importedKey) importedKey.fill(0)
  }

  async importPayload({ rawText, exportPassword, remember }: { rawText?: string | Buffer; exportPassword?: string; remember?: boolean } = {}): Promise<Record<string, unknown>> {
    if (!rawText || (typeof rawText !== 'string' && !Buffer.isBuffer(rawText))) {
      throw new Error('Conteúdo de chave inválido.')
    }
    const epochBefore = this.vaultEpoch
    const imported = await cryptoMod.importVaultKeyPayload(rawText, exportPassword)
    const importedKey = imported.masterKey
    const tx: ImportTransaction = {
      prevConfig: { ...this.deps.getConfig() },
      prevIndexJson: this.deps.index.toJSON(),
      indexMutated: false,
      configMutated: false,
      configSaved: false,
      committed: false,
    }
    try {
      if (this.vaultEpoch !== epochBefore) throw new Error('Importação cancelada: o estado do cofre mudou durante a operação.')
      if (this.remoteLockedIndex) return await this._importIntoRemoteLocked(imported, importedKey, remember, tx)
      if (this.status() !== 'sem-cofre') return await this._importIntoExistingVault(importedKey, remember, tx)
      return await this._importIntoFreshVault(imported, importedKey, remember, tx)
    } catch (e) {
      this._rollbackImport(tx, importedKey)
      throw e
    }
  }
}

interface RekeyState {
  prevVaultMeta: VaultMeta | null | undefined;
  prevConfig: EngineConfig;
  prevWraps: [string, EncryptedEnvelope][];
  mutated: boolean;
  configSaved: boolean;
  committed: boolean;
}

interface ImportTransaction {
  prevConfig: EngineConfig;
  prevIndexJson: IndexJson;
  indexMutated: boolean;
  configMutated: boolean;
  configSaved: boolean;
  committed: boolean;
}

/** Reads a KDF tag that may be raw VaultMeta, JSON, or absent. */
function readKdf(raw: unknown): VaultMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.salt !== 'string') return null;
  return sanitizeVaultMeta(obj);
}

export { sanitizeVaultMeta };