'use strict';
// Read-only access to an already-installed TeleVault profile for the headless CLI.
//
// This never boots Electron's ApplicationBootstrap/Engine.resume, never auto-mounts,
// never touches CFAPI, and never writes to config/base/index. Secrets protected by
// safeStorage/DPAPI are decrypted through an injected, read-only decryptor so this
// module stays free of any Electron import (tests pass a fake decryptor over fixtures).
//
// SECURITY: the caller must supply a decryptor that mirrors the app's safeStorage
// semantics. When a protected value exists and no decryptor is provided, we fail
// closed rather than guessing or falling back to plaintext.

import fs = require('node:fs');
import path = require('node:path');
import * as cryptoMod from '../crypto';
import * as brand from '../brand';
import type { IndexJson } from '../index-store';

export interface ProfileAccessDeps {
  /** Resolves a protected (`*Enc`) base64 value to plaintext, or null if it cannot. */
  readonly decryptProtected: (base64Value: string) => string | null;
  /**
   * Optional async path-safety probe (safe-local | cloud-files | unknown). Production
   * passes `probeCloudFilesAncestorAsync`; tests may omit it or pass a resolved fake.
   */
  readonly probeSafety?: (targetPath: string) => Promise<'safe-local' | 'cloud-files' | 'unknown'>;
}

export type ProfileReadResult =
  | {
    readonly ok: true;
    readonly dataDir: string;
    readonly syncRootPath: string;
    readonly apiId: number;
    readonly apiHash: string;
    readonly session: string;
    readonly channel: { id: string | number; hash: string | number };
    readonly masterKey: Buffer;
    /** Perfil: transfers simultaneas (config.transfersSimultaneas ?? config.tuning.transfers); clamp fica no consumidor. */
    readonly transfersSimultaneas?: unknown;
    readonly baseIndex: IndexJson | null;
  }
  | { readonly ok: false; readonly reason: string };

const PROTECTED_SECRETS = new Set(['apiHash', 'session', 'masterKey']);

function readBoundedJson(filePath: string, maxBytes: number): unknown {
  const stat = fs.lstatSync(filePath);
  // nlink>1 means another name shares these bytes (hardlink): the file identity
  // is ambiguous, so the read fails closed instead of trusting either alias.
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size <= 0 || stat.size > maxBytes) {
    throw new Error('not-a-bounded-regular-file');
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** Rebuilds config.data applying the injected decryptor to protected (`*Enc`) fields. */
function readConfigReadOnly(configPath: string, decrypt: (value: string) => string | null): Record<string, unknown> | null {
  const raw = readBoundedJson(configPath, 2 * 1024 * 1024);
  if (!raw || typeof raw !== 'object') return null;
  const data: Record<string, unknown> = {};
  // First pass: identify which protected secrets have an encrypted companion.
  const hasEncryptedCompanion = new Set<string>();
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (key.endsWith('Enc') && PROTECTED_SECRETS.has(key.slice(0, -3))) {
      hasEncryptedCompanion.add(key.slice(0, -3));
    }
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.endsWith('Enc') && PROTECTED_SECRETS.has(key.slice(0, -3))) {
      const plain = typeof value === 'string' ? decrypt(value) : null;
      if (plain === null) return null; // protected value present but undecryptable: fail closed
      data[key.slice(0, -3)] = plain;
      continue;
    }
    // Reject plaintext companion when an encrypted companion exists for the same secret.
    if (hasEncryptedCompanion.has(key) && PROTECTED_SECRETS.has(key)) {
      return null; // mixed plaintext+encrypted config is ambiguous: fail closed
    }
    data[key] = value;
  }
  return data;
}

/**
 * Reads credentials/config/index/master-key from an installed profile without any
 * mutation. `dataDir` must be an absolute local path. The async `probeSafety` (when
 * supplied) is awaited for the dataDir, the config file, and the base index before
 * any bytes are read, so a Cloud Files/reparse ancestor cannot trigger hydration.
 * Path reads also reject links/multi-hardlink ambiguity via lstat before read.
 */
export async function readInstalledProfileReadOnly(dataDir: string, deps: ProfileAccessDeps): Promise<ProfileReadResult> {
  if (!dataDir || !path.isAbsolute(dataDir) || dataDir.startsWith('\\\\')) {
    return { ok: false, reason: 'explicit-absolute-local-profile-required' };
  }
  const safe = async (target: string): Promise<boolean> => {
    if (!deps.probeSafety) return true;
    try {
      return (await deps.probeSafety(target)) === 'safe-local';
    } catch {
      return false; // a throwing probe fails closed; it must not escape the result union
    }
  };
  if (!(await safe(dataDir))) return { ok: false, reason: 'profile-not-safe-local' };

  const configPath = path.join(dataDir, 'config.json');
  if (!(await safe(configPath))) return { ok: false, reason: 'config-not-safe-local' };
  let config: Record<string, unknown> | null;
  try {
    config = readConfigReadOnly(configPath, deps.decryptProtected);
  } catch {
    return { ok: false, reason: 'config-read-failed' };
  }
  if (!config) return { ok: false, reason: 'config-protected-secret-undecryptable' };

  const apiId = Number(config.apiId);
  const apiHash = typeof config.apiHash === 'string' ? config.apiHash : '';
  const session = typeof config.session === 'string' ? config.session : '';
  const channel = config.channel as { id?: unknown; hash?: unknown } | null | undefined;
  const masterKeyText = typeof config.masterKey === 'string' ? config.masterKey : '';
  const masterKey = Buffer.from(masterKeyText, 'base64');
  const vault = config.vault as { keyCheck?: unknown } | undefined;

  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !session
    || !channel || (typeof channel.id !== 'string' && typeof channel.id !== 'number')
    || (typeof channel.hash !== 'string' && typeof channel.hash !== 'number')
    || masterKey.length !== cryptoMod.KEY_SIZE
    || (vault?.keyCheck !== undefined && !cryptoMod.verifyMasterKey(masterKey, vault.keyCheck))) {
    masterKey.fill(0);
    return { ok: false, reason: 'profile-credentials-incomplete' };
  }

  let baseIndex: IndexJson | null = null;
  const basePath = path.join(dataDir, brand.baseIndexFileName);
  try {
    if (await safe(basePath)) {
      baseIndex = readBoundedJson(basePath, 64 * 1024 * 1024) as IndexJson;
    }
  } catch {
    baseIndex = null; // absent/invalid base means conflicted classifications fail closed
  }

  return {
    ok: true,
    dataDir,
    syncRootPath: typeof config.syncRootPath === 'string' ? config.syncRootPath : '',
    apiId,
    apiHash,
    session,
    channel: { id: channel.id, hash: channel.hash },
    masterKey,
    transfersSimultaneas: config.transfersSimultaneas
      ?? (config.tuning as { transfers?: unknown } | undefined)?.transfers,
    baseIndex,
  };
}
