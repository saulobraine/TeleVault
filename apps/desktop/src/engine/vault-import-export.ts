'use strict';

import * as cryptoMod from '../crypto';
import type { VaultMeta, ImportedVaultKey } from '../crypto';
import type { IndexStore, IndexJson } from '../index-store';
import type { EngineConfig } from './engine-types';
import {
  type ImportTransaction,
  type RemoteLockedIndex,
  sanitizeVaultMeta,
  resolveImportedVaultMeta,
} from './vault-key-ops';

export interface VaultImportHost {
  masterKey: Buffer | null;
  vaultEpoch: number;
  remoteLockedIndex: RemoteLockedIndex | null;
  status(): string;
  deps: {
    index: IndexStore;
    getConfig: () => EngineConfig;
    setConfig: (cfg: EngineConfig) => void;
    saveConfig: (cfg: EngineConfig) => void;
    log: (...args: unknown[]) => void;
    emit: () => void;
    audit: (type: string, detail: unknown, meta: Record<string, unknown>) => void;
    backupNow: () => Promise<void>;
    hasPeer: () => boolean;
    writeBaseIndex: (data: IndexJson) => void;
    triggerAutoMount: () => Promise<void>;
    getVaultState: () => Record<string, unknown>;
    onUnlockedConnected: () => void;
  };
  _swapMasterKey(newKey: Buffer): void;
  _applyRememberOption(masterKey: Buffer, remember?: boolean): void;
}

export async function exportVaultPayload(host: VaultImportHost, exportPassword?: string): Promise<{ json: string; encrypted: boolean }> {
  if (!host.masterKey) throw new Error('Desbloqueie o cofre antes de exportar a chave.');
  const vaultMeta = host.deps.index.liveMeta().vault || host.deps.getConfig().vault;
  if (!vaultMeta || !vaultMeta.keyCheck) throw new Error('Cofre ainda não configurado.');
  const epochBefore = host.vaultEpoch;
  const keyCopy = Buffer.from(host.masterKey);
  try {
    const json = await cryptoMod.exportVaultKeyPayload(keyCopy, vaultMeta, exportPassword);
    if (host.vaultEpoch !== epochBefore || !host.masterKey) {
      throw new Error('Exportação cancelada: o cofre foi bloqueado durante a operação.');
    }
    return { json, encrypted: typeof exportPassword === 'string' && exportPassword.length > 0 };
  } finally {
    keyCopy.fill(0);
  }
}

export async function importIntoRemoteLocked(
  host: VaultImportHost,
  imported: ImportedVaultKey,
  importedKey: Buffer,
  remember?: boolean,
  tx?: ImportTransaction,
): Promise<Record<string, unknown>> {
  const remote = host.remoteLockedIndex;
  if (!remote) throw new Error('Nenhum índice remoto bloqueado.');
  let data: IndexJson;
  try {
    data = (await cryptoMod.decryptIndexPayloadAsync(importedKey, remote.rawBuf)) as IndexJson;
  } catch {
    throw new Error('A chave importada não decifra o índice remoto deste cofre.');
  }
  if (data.meta?.vault?.keyCheck && !cryptoMod.verifyMasterKey(importedKey, data.meta.vault.keyCheck)) {
    throw new Error('A chave importada não corresponde ao verificador do cofre.');
  }
  const rawVaultMeta = data.meta?.vault || imported.vault;
  const vaultMeta: VaultMeta | null = rawVaultMeta ? sanitizeVaultMeta(rawVaultMeta) : null;
  if (vaultMeta) data = { ...data, meta: { ...(data.meta || {}), vault: vaultMeta } };
  const cfg = host.deps.getConfig();
  if (tx) tx.configMutated = true;
  cfg.lastBackupMsgId = remote.msgId;
  if (vaultMeta) cfg.vault = vaultMeta;
  host._applyRememberOption(importedKey, remember);
  host.deps.saveConfig(cfg);
  if (tx) tx.configSaved = true;
  if (tx) tx.indexMutated = true;
  host.deps.index.fromJSON(data);
  host.deps.index.saveNow();
  await host.deps.index.flushSave(); // P1-2
  host.deps.writeBaseIndex(data);
  host._swapMasterKey(importedKey);
  host.remoteLockedIndex = null;
  if (tx) tx.committed = true;
  host.deps.log(`Chave importada, cofre desbloqueado e índice restaurado (${host.deps.index.stats().files} arquivos).`);
  host.deps.emit();
  await host.deps.triggerAutoMount();
  return host.deps.getVaultState();
}

export async function importIntoExistingVault(
  host: VaultImportHost,
  importedKey: Buffer,
  remember?: boolean,
  tx?: ImportTransaction,
): Promise<Record<string, unknown>> {
  const cfg = host.deps.getConfig();
  const vaultMeta = host.deps.index.liveMeta().vault || cfg.vault;
  if (!vaultMeta || !vaultMeta.keyCheck || !cryptoMod.verifyMasterKey(importedKey, vaultMeta.keyCheck)) {
    throw new Error('A chave importada não corresponde a este cofre.');
  }
  if (tx) tx.configMutated = true;
  host._applyRememberOption(importedKey, remember);
  host.deps.saveConfig(cfg);
  if (tx) tx.configSaved = true;
  host._swapMasterKey(importedKey);
  if (tx) tx.committed = true;
  host.deps.log('Cofre desbloqueado via chave importada.');
  host.deps.emit();
  host.deps.onUnlockedConnected();
  return host.deps.getVaultState();
}

export async function importIntoFreshVault(
  host: VaultImportHost,
  imported: ImportedVaultKey,
  importedKey: Buffer,
  remember?: boolean,
  tx?: ImportTransaction,
): Promise<Record<string, unknown>> {
  const vaultMeta = resolveImportedVaultMeta(imported, importedKey);
  const cfg = host.deps.getConfig();
  if (tx) tx.configMutated = true;
  cfg.vault = vaultMeta;
  host._applyRememberOption(importedKey, !!remember);
  host.deps.saveConfig(cfg);
  if (tx) tx.configSaved = true;
  if (tx) tx.indexMutated = true;
  host.deps.index.liveMeta().vault = vaultMeta;
  host.deps.index.changed();
  host.deps.index.saveNow();
  await host.deps.index.flushSave(); // P1-2: persistido antes de emitChange/backupNow
  host._swapMasterKey(importedKey);
  if (tx) tx.committed = true;
  host.deps.index.emitChange();
  if (host.deps.hasPeer()) host.deps.backupNow().catch((e) => host.deps.log('Backup após importação falhou:', (e as Error).message));
  host.deps.audit('KEY_IMPORT', 'Cofre configurado e desbloqueado via chave importada', {});
  host.deps.log('Cofre configurado e desbloqueado via chave importada.');
  host.deps.emit();
  await host.deps.triggerAutoMount();
  return host.deps.getVaultState();
}

export function rollbackVaultImport(host: VaultImportHost, tx: ImportTransaction, importedKey: Buffer): void {
  if (tx.committed) return;
  if (tx.indexMutated) host.deps.index.fromJSON(tx.prevIndexJson);
  if (tx.configMutated) {
    host.deps.setConfig(tx.prevConfig);
    if (tx.configSaved) {
      try { host.deps.saveConfig(tx.prevConfig); } catch {}
    }
  }
  if (host.masterKey !== importedKey) importedKey.fill(0);
}

export async function importVaultPayload(
  host: VaultImportHost,
  { rawText, exportPassword, remember }: { rawText?: string | Buffer; exportPassword?: string; remember?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (!rawText || (typeof rawText !== 'string' && !Buffer.isBuffer(rawText))) {
    throw new Error('Conteúdo de chave inválido.');
  }
  const epochBefore = host.vaultEpoch;
  const imported = await cryptoMod.importVaultKeyPayload(rawText, exportPassword);
  const importedKey = imported.masterKey;
  const tx: ImportTransaction = {
    prevConfig: { ...host.deps.getConfig() },
    prevIndexJson: host.deps.index.toJSON(),
    indexMutated: false,
    configMutated: false,
    configSaved: false,
    committed: false,
  };
  try {
    if (host.vaultEpoch !== epochBefore) throw new Error('Importação cancelada: o estado do cofre mudou durante a operação.');
    if (host.remoteLockedIndex) return await importIntoRemoteLocked(host, imported, importedKey, remember, tx);
    if (host.status() !== 'sem-cofre') return await importIntoExistingVault(host, importedKey, remember, tx);
    return await importIntoFreshVault(host, imported, importedKey, remember, tx);
  } catch (e) {
    rollbackVaultImport(host, tx, importedKey);
    throw e;
  }
}
