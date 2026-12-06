'use strict';

import * as cryptoMod from '../crypto';
import type { VaultMeta, EncryptedEnvelope, ImportedVaultKey } from '../crypto';
import type { IndexStore, IndexJson } from '../index-store';
import type { EngineConfig } from './engine-types';

/** A remote index that arrived encrypted while the vault was locked. */
export interface RemoteLockedIndex {
  msgId: number;
  rawBuf: Buffer;
  kdf?: unknown;
  [key: string]: unknown;
}

export interface VaultState {
  status: string;
  configured: boolean;
  unlocked: boolean;
  remembered: boolean;
  canRemember: boolean;
  remoteLocked: boolean;
}

export interface RekeyState {
  prevVaultMeta: VaultMeta | null | undefined;
  prevConfig: EngineConfig;
  prevWraps: [string, EncryptedEnvelope][];
  mutated: boolean;
  configSaved: boolean;
  committed: boolean;
}

export interface ImportTransaction {
  prevConfig: EngineConfig;
  prevIndexJson: IndexJson;
  indexMutated: boolean;
  configMutated: boolean;
  configSaved: boolean;
  committed: boolean;
}

export function sanitizeVaultMeta(vm: unknown): VaultMeta | null {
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

export function buildVaultMeta(salt: Buffer, scryptParams: Record<string, unknown>, masterKey: Buffer): VaultMeta {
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

/** Reads a KDF tag that may be raw VaultMeta, JSON, or absent. */
export function readKdf(raw: unknown): VaultMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.salt !== 'string') return null;
  return sanitizeVaultMeta(obj);
}

export function rewrapAllFileKeys(index: IndexStore, oldKey: Buffer, newKey: Buffer): [string, EncryptedEnvelope][] {
  const rewrapped: [string, EncryptedEnvelope][] = [];
  for (const [key, node] of index.nodes.entries()) {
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

export function resolveImportedVaultMeta(imported: ImportedVaultKey, importedKey: Buffer): VaultMeta | null {
  const existing = imported.vault;
  const validExisting = existing
    && typeof existing.salt === 'string'
    && existing.salt.length > 0
    && existing.keyCheck
    && cryptoMod.verifyMasterKey(importedKey, existing.keyCheck);
  if (validExisting) return sanitizeVaultMeta(existing);
  return sanitizeVaultMeta(buildVaultMeta(cryptoMod.generateSalt(), { ...cryptoMod.DEFAULT_SCRYPT_PARAMS }, importedKey));
}
