'use strict';
// Minimal, opt-in Electron profile-reader mode for the headless CLI.
//
// Runs BEFORE normal bootstrap: it never constructs Engine/ApplicationBootstrap, never
// resumes/mounts, never registers CFAPI, starts watchers/timers, or migrates/writes the
// profile. It isolates userData/log/temp, verifies the source profile is safe-local
// before reading, decrypts only the required settings/key via Electron safeStorage
// after `app.whenReady()`, and emits the result as JSON over stdout (secrets included
// only there, never logged). The CLI consumes that JSON; any failure is reported as a
// typed blocked status, never a plaintext fallback.
//
// This module is testable via injected deps; the real Electron wiring lives in the
// `startElectronProfileRead` function at the bottom and only runs when this file is the
// entrypoint of a dedicated helper invocation.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cryptoMod from '../crypto';
import * as brand from '../brand';
import type { IndexJson } from '../index-store';

export type ProfileReadBlocked =
  | 'explicit-absolute-local-profile-required'
  | 'isolated-userdata-unavailable'
  | 'isolated-userdata-not-safe-local'
  | 'source-profile-not-safe-local'
  | 'config-missing-or-unsafe'
  | 'protected-secret-undecryptable'
  | 'profile-credentials-incomplete';

export interface ProfileReadPayload {
  readonly apiId: number;
  readonly apiHash: string;
  readonly session: string;
  readonly channel: { id: string | number; hash: string | number };
  readonly masterKeyBase64: string;
  readonly syncRootPath: string;
  /** Perfil: transfers simultaneas (config.transfersSimultaneas ?? config.tuning.transfers); clamp fica no consumidor. */
  readonly transfersSimultaneas?: unknown;
  readonly baseIndex: IndexJson | null;
  /** Profile local index, read read-only under the same probe discipline. */
  readonly localIndex: IndexJson | null;
}

export type ProfileReadOutcome =
  | { readonly ok: true; readonly payload: ProfileReadPayload }
  | { readonly ok: false; readonly reason: ProfileReadBlocked };

export interface ProfileReadDeps {
  readonly probeSafety: (targetPath: string) => Promise<'safe-local' | 'cloud-files' | 'unknown'>;
  /** Electron safeStorage decrypt, available only after app ready. */
  readonly decryptProtected: (base64Value: string) => string | null;
  readonly lstatSync?: typeof fs.lstatSync;
  readonly readFileSync?: typeof fs.readFileSync;
}

const PROTECTED_SECRETS = new Set(['apiHash', 'session', 'masterKey']);

function readBoundedRegular(filePath: string, maxBytes: number, deps: ProfileReadDeps): string {
  const lstatSync = deps.lstatSync ?? fs.lstatSync;
  const readFileSync = deps.readFileSync ?? fs.readFileSync;
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0 || stat.size > maxBytes) {
    throw new Error('not-a-bounded-regular-file');
  }
  return readFileSync(filePath, 'utf8');
}

/** Pure: applies the decryptor to `*Enc` fields; rejects mixed plaintext+encrypted companions. */
export function mergeProtectedConfig(raw: Record<string, unknown>, decrypt: (value: string) => string | null): Record<string, unknown> | null {
  const hasEncryptedCompanion = new Set<string>();
  for (const key of Object.keys(raw)) {
    if (key.endsWith('Enc') && PROTECTED_SECRETS.has(key.slice(0, -3))) hasEncryptedCompanion.add(key.slice(0, -3));
  }
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.endsWith('Enc') && PROTECTED_SECRETS.has(key.slice(0, -3))) {
      const plain = typeof value === 'string' ? decrypt(value) : null;
      if (plain === null) return null;
      data[key.slice(0, -3)] = plain;
      continue;
    }
    if (hasEncryptedCompanion.has(key) && PROTECTED_SECRETS.has(key)) return null;
    data[key] = value;
  }
  return data;
}

/** Reads + validates the profile, given already-established reads and decryptor. */
async function readProfilePayload(dataDir: string, deps: ProfileReadDeps): Promise<ProfileReadOutcome> {
  if (!dataDir || !path.isAbsolute(dataDir) || dataDir.startsWith('\\\\')) {
    return { ok: false, reason: 'explicit-absolute-local-profile-required' };
  }
  const safe = async (target: string): Promise<boolean> => {
    try {
      return (await deps.probeSafety(target)) === 'safe-local';
    } catch {
      return false;
    }
  };
  if (!(await safe(dataDir))) return { ok: false, reason: 'source-profile-not-safe-local' };

  const configPath = path.join(dataDir, 'config.json');
  if (!(await safe(configPath))) return { ok: false, reason: 'config-missing-or-unsafe' };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readBoundedRegular(configPath, 2 * 1024 * 1024, deps)) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'config-missing-or-unsafe' };
  }
  const config = mergeProtectedConfig(raw, deps.decryptProtected);
  if (!config) return { ok: false, reason: 'protected-secret-undecryptable' };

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
    if (await safe(basePath)) baseIndex = JSON.parse(readBoundedRegular(basePath, 64 * 1024 * 1024, deps)) as IndexJson;
  } catch {
    baseIndex = null;
  }
  let localIndex: IndexJson | null = null;
  const localPath = path.join(dataDir, brand.localIndexFileName);
  try {
    if (await safe(localPath)) localIndex = JSON.parse(readBoundedRegular(localPath, 64 * 1024 * 1024, deps)) as IndexJson;
  } catch {
    localIndex = null;
  }

  return {
    ok: true,
    payload: {
      apiId, apiHash, session,
      channel: { id: channel.id, hash: channel.hash },
      masterKeyBase64: masterKeyText,
      syncRootPath: typeof config.syncRootPath === 'string' ? config.syncRootPath : '',
      transfersSimultaneas: config.transfersSimultaneas
        ?? (config.tuning as { transfers?: unknown } | undefined)?.transfers,
      baseIndex,
      localIndex,
    },
  };
}

export interface ProfileReadOrchestratorDeps extends ProfileReadDeps {
  readonly app: {
    setPath(name: 'userData', value: string): void;
    whenReady(): Promise<unknown>;
    quit(): void;
  };
  readonly createIsolatedUserData: () => Promise<string>;
}

/**
 * Orchestrates the isolated pre-bootstrap read: isolate userData, verify it, wait for
 * Electron ready (safeStorage then usable), read the profile, emit JSON. Never boots
 * Engine, never writes the profile. Returns the outcome for the caller/tests.
 */
export async function runProfileReadOrchestration(
  sourceProfile: string | undefined,
  deps: ProfileReadOrchestratorDeps,
): Promise<ProfileReadOutcome> {
  let isolated: string;
  try {
    isolated = await deps.createIsolatedUserData();
  } catch {
    return { ok: false, reason: 'isolated-userdata-unavailable' };
  }
  if ((await deps.probeSafety(isolated)) !== 'safe-local') {
    return { ok: false, reason: 'isolated-userdata-not-safe-local' };
  }
  deps.app.setPath('userData', isolated);
  await deps.app.whenReady();
  return readProfilePayload(sourceProfile ?? '', deps);
}

/** Test-visible so fixtures can exercise the payload reader directly. */
export { readProfilePayload };

/**
 * Writes the outcome as one JSON line and resolves only after the pipe flushed
 * it. The payload carries both indexes (bounded at 64 MiB each in the producer),
 * far beyond a pipe buffer: resolving earlier and quitting would truncate the
 * line mid-JSON and the parent would fail closed on bad JSON. Secrets travel
 * only over stdout to the parent CLI, never through logs.
 */
export function emitProfileResult(stream: NodeJS.WritableStream, outcome: ProfileReadOutcome): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.write(`${JSON.stringify(outcome)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Production entrypoint used only by a dedicated Electron helper invocation. */
export async function startElectronProfileRead(sourceProfile?: string): Promise<void> {
  // Loaded lazily so this module stays import-safe under plain Node tests.
  const { app, safeStorage } = require('electron') as typeof import('electron');
  const { probeCloudFilesAncestorAsync } = require('./electron-user-data') as typeof import('./electron-user-data');
  let isolatedDir: string | null = null;
  const cleanupIsolated = (): void => {
    if (!isolatedDir) return;
    // Remove only the isolated helper profile, never the source profile.
    try { fs.rmSync(isolatedDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  const createIsolatedUserData = async (): Promise<string> => {
    const tempRoot = os.tmpdir();
    if (await probeCloudFilesAncestorAsync(tempRoot) !== 'safe-local') throw new Error('temp root not local');
    const dir = await fs.promises.mkdtemp(path.join(tempRoot, 'televault-profile-reader-'));
    if (await probeCloudFilesAncestorAsync(dir) !== 'safe-local') {
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw new Error('isolated not local');
    }
    isolatedDir = dir;
    return dir;
  };
  app.once('will-quit', cleanupIsolated);
  const outcome = await runProfileReadOrchestration(sourceProfile, {
    app,
    createIsolatedUserData,
    probeSafety: (target) => probeCloudFilesAncestorAsync(target),
    decryptProtected: (base64Value) => {
      try {
        if (!safeStorage.isEncryptionAvailable()) return null;
        return safeStorage.decryptString(Buffer.from(base64Value, 'base64'));
      } catch {
        return null;
      }
    },
  });
  try {
    await emitProfileResult(process.stdout, outcome);
  } catch {
    // The parent pipe is gone; nothing more can be delivered. Cleanup still runs.
  }
  cleanupIsolated();
  app.quit();
}
