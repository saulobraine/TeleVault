'use strict';
// Authenticated part-checkpoint key: HKDF-SHA256 from the vault master key with a
// dedicated salt, sealed by safeStorage/DPAPI. The key never touches disk in clear;
// missing safeStorage or master key fails closed with a named error.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');

export const PART_CHECKPOINT_KEY_ID = 'cp-hmac-v2';
export const PART_CHECKPOINT_HKDF_INFO = 'televault:partcp:v2';

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const ENVELOPE_FILE_NAME = 'checkpoint-key.json';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export interface PartCheckpointKey {
  kid: string;
  key: Buffer;
}

export interface PartCheckpointKeyProvider {
  resolveKey(): Promise<PartCheckpointKey>;
}

/** Fail-closed error: the authenticated checkpoint cannot operate without safeStorage/masterKey. */
export class CheckpointKeyUnavailableError extends Error {
  readonly code = 'CHECKPOINT_KEY_UNAVAILABLE';

  constructor(message = 'Armazenamento seguro (DPAPI/safeStorage) ou chave mestra indisponivel: checkpoint autenticado desligado.') {
    super(message);
    this.name = 'CheckpointKeyUnavailableError';
    Object.setPrototypeOf(this, CheckpointKeyUnavailableError.prototype);
  }
}

export function derivePartCheckpointKey(masterKey: Buffer, salt: Buffer): Buffer {
  const raw = crypto.hkdfSync('sha256', masterKey, salt, PART_CHECKPOINT_HKDF_INFO, KEY_BYTES);
  return Buffer.from(raw);
}

interface KeyEnvelope {
  kid: string;
  saltB64: string;
  sealedB64: string;
}

export interface PartCheckpointKeyVaultOptions {
  envelopePath: string;
  masterKeyProvider: () => Buffer | null;
  safeStorageProvider: () => SafeStorageLike | null;
  log?: (line: string) => void;
}

function requireSafeStorage(options: PartCheckpointKeyVaultOptions): SafeStorageLike {
  const storage = options.safeStorageProvider();
  if (!storage || !storage.isEncryptionAvailable()) throw new CheckpointKeyUnavailableError();
  return storage;
}

function requireMasterKey(options: PartCheckpointKeyVaultOptions): Buffer {
  const masterKey = options.masterKeyProvider();
  if (!masterKey || masterKey.length !== KEY_BYTES) throw new CheckpointKeyUnavailableError();
  return masterKey;
}

function parseEnvelope(raw: string): KeyEnvelope | null {
  try {
    const parsed = JSON.parse(raw) as { kid?: unknown; saltB64?: unknown; sealedB64?: unknown };
    if (typeof parsed.kid !== 'string') return null;
    if (typeof parsed.saltB64 !== 'string' || !parsed.saltB64) return null;
    if (typeof parsed.sealedB64 !== 'string' || !parsed.sealedB64) return null;
    return { kid: parsed.kid, saltB64: parsed.saltB64, sealedB64: parsed.sealedB64 };
  } catch {
    return null;
  }
}

function sealKey(storage: SafeStorageLike, key: Buffer): string {
  return storage.encryptString(key.toString('base64')).toString('base64');
}

function unsealKey(storage: SafeStorageLike, sealedB64: string): Buffer | null {
  try {
    const plain = storage.decryptString(Buffer.from(sealedB64, 'base64'));
    const key = Buffer.from(plain, 'base64');
    if (key.length !== KEY_BYTES) return null;
    return key;
  } catch {
    return null;
  }
}

async function writeEnvelopeAtomically(envelopePath: string, envelope: KeyEnvelope): Promise<void> {
  await fs.promises.mkdir(path.dirname(envelopePath), { recursive: true });
  const tmpPath = `${envelopePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmpPath, envelopePath);
}

async function readEnvelope(envelopePath: string): Promise<KeyEnvelope | null> {
  try {
    return parseEnvelope(await fs.promises.readFile(envelopePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Derives the checkpoint HMAC key from the vault master key and persists only a
 * safeStorage-sealed copy of it. A changed master key (rekey) yields a fresh key,
 * so every checkpoint signed under the old key stops verifying by construction.
 */
export class PartCheckpointKeyVault implements PartCheckpointKeyProvider {
  private readonly options: PartCheckpointKeyVaultOptions;
  private readonly log: (line: string) => void;

  constructor(options: PartCheckpointKeyVaultOptions) {
    this.options = options;
    this.log = options.log ?? (() => {});
  }

  async resolveKey(): Promise<PartCheckpointKey> {
    const storage = requireSafeStorage(this.options);
    const masterKey = requireMasterKey(this.options);
    const envelope = await readEnvelope(this.options.envelopePath);
    if (!envelope) return this.createKey(storage, masterKey);
    return this.resolveFromEnvelope(storage, masterKey, envelope);
  }

  private async resolveFromEnvelope(storage: SafeStorageLike, masterKey: Buffer, envelope: KeyEnvelope): Promise<PartCheckpointKey> {
    if (envelope.kid !== PART_CHECKPOINT_KEY_ID) {
      this.log('[checkpoint-key] rotacionada motivo=kid-divergente');
      return this.createKey(storage, masterKey);
    }
    const salt = Buffer.from(envelope.saltB64, 'base64');
    const derived = derivePartCheckpointKey(masterKey, salt);
    const sealed = unsealKey(storage, envelope.sealedB64);
    if (!sealed) {
      derived.fill(0);
      this.log('[checkpoint-key] rotacionada motivo=envelope-invalido');
      return this.createKey(storage, masterKey);
    }
    const matches = crypto.timingSafeEqual(sealed, derived);
    sealed.fill(0);
    if (!matches) {
      derived.fill(0);
      this.log('[checkpoint-key] rotacionada motivo=master-key-alterada');
      return this.createKey(storage, masterKey);
    }
    return { kid: PART_CHECKPOINT_KEY_ID, key: derived };
  }

  private async createKey(storage: SafeStorageLike, masterKey: Buffer): Promise<PartCheckpointKey> {
    const salt = crypto.randomBytes(SALT_BYTES);
    const key = derivePartCheckpointKey(masterKey, salt);
    const envelope: KeyEnvelope = {
      kid: PART_CHECKPOINT_KEY_ID,
      saltB64: salt.toString('base64'),
      sealedB64: sealKey(storage, key),
    };
    await writeEnvelopeAtomically(this.options.envelopePath, envelope);
    return { kid: PART_CHECKPOINT_KEY_ID, key };
  }
}

/** Default envelope location beside the checkpoint directory. */
export function checkpointKeyEnvelopePath(dataDir: string): string {
  return path.join(dataDir, ENVELOPE_FILE_NAME);
}
