'use strict';
// Wires the authenticated intra-message part checkpoint once the vault is unlocked.
// The feature stays inert while the vault is locked or when safeStorage is not a
// real encryptor (Linux basic_text without keyring).
import path = require('node:path');
import type { Engine } from './engine-facade';
import { PartCheckpointKeyVault, checkpointKeyEnvelopePath } from '../telegram/part-checkpoint-key';
import type { PartCheckpointKeyProvider, SafeStorageLike } from '../telegram/part-checkpoint-key';

export interface CheckpointSafeStorage extends SafeStorageLike {
  getSelectedStorageBackend?: () => string;
}

/** Resolves Electron's safeStorage lazily (never captured at module load). */
export function resolveElectronSafeStorage(): CheckpointSafeStorage | null {
  try {
    const { safeStorage } = require('electron') as { safeStorage?: CheckpointSafeStorage };
    return safeStorage ?? null;
  } catch {
    return null;
  }
}

const SECURE_STORAGE_BACKENDS = new Set(['dpapi', 'keychain', 'gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

/**
 * Resolves the effective safeStorage backend name. Electron only exposes
 * getSelectedStorageBackend on Linux: Windows is always DPAPI and macOS is always
 * Keychain. Linux without the function (or reporting anything outside the
 * whitelist) is treated as insecure.
 */
export function resolveStorageBackend(storage: CheckpointSafeStorage | null, platform: string = process.platform): string {
  if (!storage) return 'unknown';
  if (typeof storage.getSelectedStorageBackend === 'function') return storage.getSelectedStorageBackend();
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return 'keychain';
  return 'unknown';
}

/** Only a whitelisted backend counts as a real encryptor (basic_text/unknown/absent is refused). */
export function isSecureStorageBackend(storage: CheckpointSafeStorage | null, platform: string = process.platform): boolean {
  if (!storage) return false;
  if (!storage.isEncryptionAvailable()) return false;
  return SECURE_STORAGE_BACKENDS.has(resolveStorageBackend(storage, platform));
}

export function checkpointKeyEnvelopeFor(engine: Engine): string {
  return checkpointKeyEnvelopePath(engine.dataDir);
}

export function checkpointDirFor(engine: Engine): string {
  return path.join(engine.dataDir, 'part-cp');
}

function storageProviderFor(engine: Engine): () => CheckpointSafeStorage | null {
  const provided = engine.safeStorageProvider;
  if (typeof provided === 'function') return provided;
  return resolveElectronSafeStorage;
}

function secureStorage(engine: Engine): CheckpointSafeStorage | null {
  const candidate = storageProviderFor(engine)();
  if (!isSecureStorageBackend(candidate)) return null;
  return candidate;
}

function hasCheckpointStorage(engine: Engine): boolean {
  return Boolean(engine.tg) && typeof engine.tg!.configurePartCheckpoint === 'function';
}

/** Disables the checkpoint wiring (locked vault or insecure backend): feature inert, nothing thrown. */
export function disablePartCheckpoint(engine: Engine): void {
  if (!hasCheckpointStorage(engine)) return;
  engine.tg!.configurePartCheckpoint(null, null);
}

/**
 * Called after unlock and after client creation. Without master key or with an
 * insecure safeStorage backend the feature is disabled and the degradation logged.
 */
export function syncPartCheckpointWiring(engine: Engine): void {
  if (!hasCheckpointStorage(engine)) return;
  if (!engine._masterKey) {
    disablePartCheckpoint(engine);
    return;
  }
  const storage = secureStorage(engine);
  if (!storage) {
    const insecure = storageProviderFor(engine)();
    if (!insecure || !insecure.isEncryptionAvailable()) {
      engine.log('[checkpoint] desligado motivo=safeStorage-indisponivel');
      disablePartCheckpoint(engine);
      return;
    }
    engine.log(`[checkpoint] desligado motivo=backend-inseguro backend=${resolveStorageBackend(insecure)}`);
    disablePartCheckpoint(engine);
    return;
  }
  const provider: PartCheckpointKeyProvider = new PartCheckpointKeyVault({
    envelopePath: checkpointKeyEnvelopeFor(engine),
    masterKeyProvider: () => engine._masterKey,
    safeStorageProvider: () => secureStorage(engine),
    log: (line) => engine.log(line),
  });
  engine.tg!.configurePartCheckpoint(checkpointDirFor(engine), provider);
}
