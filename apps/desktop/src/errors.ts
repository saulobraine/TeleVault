// Standardized error classes and codes for TeleVault.

/** Base error class with optional error code. */
export class TeleVaultError extends Error {
  readonly code: string | undefined;

  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { cause: options?.cause });
    this.name = 'TeleVaultError';
    this.code = options?.code;
    Object.setPrototypeOf(this, TeleVaultError.prototype);
  }
}

/** Options accepted by every TeleVaultError subclass. */
interface ErrorOptionsWithCode {
  cause?: unknown;
  code?: string;
}

/** Error thrown when cryptographic operations fail. */
export class CryptoError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { ...options, code: options?.code || 'CRYPTO_ERROR' });
    this.name = 'CryptoError';
    Object.setPrototypeOf(this, CryptoError.prototype);
  }
}

/** Error thrown when master key derivation fails. */
export class KeyDerivationError extends CryptoError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { ...options, code: 'KEY_DERIVATION_FAILED' });
    this.name = 'KeyDerivationError';
    Object.setPrototypeOf(this, KeyDerivationError.prototype);
  }
}

/** Error thrown when authentication/decryption fails (wrong password, corrupted data). */
export class AuthenticationError extends CryptoError {
  constructor(message: string, options?: ErrorOptionsWithCode) {
    super(message, { ...options, code: 'AUTHENTICATION_FAILED' });
    this.name = 'AuthenticationError';
    Object.setPrototypeOf(this, AuthenticationError.prototype);
  }
}

/** Error thrown when vault operations are performed in invalid state. */
export class VaultStateError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { ...options, code: options?.code || 'VAULT_STATE_ERROR' });
    this.name = 'VaultStateError';
    Object.setPrototypeOf(this, VaultStateError.prototype);
  }
}

/** Error thrown when vault is locked but operation requires it unlocked. */
export class VaultLockedError extends VaultStateError {
  constructor(message = 'Cofre bloqueado: desbloqueie antes de continuar.') {
    super(message, { code: 'VAULT_LOCKED' });
    this.name = 'VaultLockedError';
    Object.setPrototypeOf(this, VaultLockedError.prototype);
  }
}

/** Error thrown when vault is already configured. */
export class VaultAlreadyConfiguredError extends VaultStateError {
  constructor(message = 'O cofre já está configurado.') {
    super(message, { code: 'VAULT_ALREADY_CONFIGURED' });
    this.name = 'VaultAlreadyConfiguredError';
    Object.setPrototypeOf(this, VaultAlreadyConfiguredError.prototype);
  }
}

/** Error thrown when vault is not configured. */
export class VaultNotConfiguredError extends VaultStateError {
  constructor(message = 'Cofre ainda não configurado.') {
    super(message, { code: 'VAULT_NOT_CONFIGURED' });
    this.name = 'VaultNotConfiguredError';
    Object.setPrototypeOf(this, VaultNotConfiguredError.prototype);
  }
}

/** Error thrown when password is incorrect. */
export class InvalidPasswordError extends AuthenticationError {
  constructor(message = 'Senha mestra incorreta.') {
    super(message, { code: 'INVALID_PASSWORD' });
    this.name = 'InvalidPasswordError';
    Object.setPrototypeOf(this, InvalidPasswordError.prototype);
  }
}

/** Error thrown when API credentials are invalid. */
export class InvalidApiCredentialsError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { ...options, code: 'INVALID_API_CREDENTIALS' });
    this.name = 'InvalidApiCredentialsError';
    Object.setPrototypeOf(this, InvalidApiCredentialsError.prototype);
  }
}

/** Error thrown when Telegram API returns an error. */
export class TelegramApiError extends TeleVaultError {
  readonly statusCode?: number;
  readonly errorCode?: string;

  constructor(message: string, options?: { cause?: unknown; statusCode?: number; errorCode?: string; code?: string }) {
    super(message, { ...options, code: options?.code || 'TELEGRAM_API_ERROR' });
    this.name = 'TelegramApiError';
    this.statusCode = options?.statusCode;
    this.errorCode = options?.errorCode;
    Object.setPrototypeOf(this, TelegramApiError.prototype);
  }
}

/** Error thrown when Telegram FLOOD_WAIT is encountered. */
export class FloodWaitError extends TelegramApiError {
  readonly waitSeconds: number;

  constructor(waitSeconds: number, options?: ErrorOptionsWithCode) {
    super(`FLOOD_WAIT: aguarde ${waitSeconds}s`, { ...options, code: 'FLOOD_WAIT', errorCode: 'FLOOD_WAIT' });
    this.name = 'FloodWaitError';
    this.waitSeconds = waitSeconds;
    Object.setPrototypeOf(this, FloodWaitError.prototype);
  }
}

/** Error thrown when index/store operations fail. */
export class IndexError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { ...options, code: options?.code || 'INDEX_ERROR' });
    this.name = 'IndexError';
    Object.setPrototypeOf(this, IndexError.prototype);
  }
}

/** Error thrown when index corruption is detected. */
export class IndexCorruptedError extends IndexError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { ...options, code: 'INDEX_CORRUPTED' });
    this.name = 'IndexCorruptedError';
    Object.setPrototypeOf(this, IndexCorruptedError.prototype);
  }
}

/** Error thrown when file operations fail. */
export class FileSystemError extends TeleVaultError {
  readonly path?: string;
  readonly errno?: number;

  constructor(message: string, options?: { cause?: unknown; path?: string; errno?: number; code?: string }) {
    super(message, { ...options, code: options?.code || 'FS_ERROR' });
    this.name = 'FileSystemError';
    this.path = options?.path;
    this.errno = options?.errno;
    Object.setPrototypeOf(this, FileSystemError.prototype);
  }
}

/** Error thrown when mount operations fail. */
export class MountError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { ...options, code: options?.code || 'MOUNT_ERROR' });
    this.name = 'MountError';
    Object.setPrototypeOf(this, MountError.prototype);
  }
}

/** Error thrown when WebDAV server operations fail. */
export class WebDavError extends TeleVaultError {
  readonly statusCode: number;

  constructor(message: string, statusCode: number, options?: { cause?: unknown }) {
    super(message, { ...options, code: 'WEBDAV_ERROR' });
    this.name = 'WebDavError';
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, WebDavError.prototype);
  }
}

/** Error thrown when configuration is invalid. */
export class ConfigError extends TeleVaultError {
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, { ...options, code: options?.code || 'CONFIG_ERROR' });
    this.name = 'ConfigError';
    Object.setPrototypeOf(this, ConfigError.prototype);
  }
}

/** Error thrown when secure storage (DPAPI/safeStorage) is unavailable. */
export class SecureStorageUnavailableError extends TeleVaultError {
  constructor(message = 'Armazenamento seguro (DPAPI) indisponível neste ambiente.') {
    super(message, { code: 'SECURE_STORAGE_UNAVAILABLE' });
    this.name = 'SecureStorageUnavailableError';
    Object.setPrototypeOf(this, SecureStorageUnavailableError.prototype);
  }
}

/** Error thrown when an operation is cancelled. */
export class OperationCancelledError extends TeleVaultError {
  constructor(message = 'Operação cancelada.') {
    super(message, { code: 'OPERATION_CANCELLED' });
    this.name = 'OperationCancelledError';
    Object.setPrototypeOf(this, OperationCancelledError.prototype);
  }
}

/** Error thrown when a timeout occurs. */
export class TimeoutError extends TeleVaultError {
  constructor(message = 'Tempo limite excedido.', options?: { cause?: unknown }) {
    super(message, { ...options, code: 'TIMEOUT' });
    this.name = 'TimeoutError';
    Object.setPrototypeOf(this, TimeoutError.prototype);
  }
}

/** Type guard to check if an error is a TeleVaultError. */
export function isTeleVaultError(error: unknown): error is TeleVaultError {
  return error instanceof TeleVaultError;
}

/** Extracts error code from any error, falling back to 'UNKNOWN_ERROR'. */
export function getErrorCode(error: unknown): string {
  if (isTeleVaultError(error)) return error.code || 'TELEVAULT_ERROR';
  if (error instanceof Error) return 'ERROR';
  return 'UNKNOWN_ERROR';
}

/** Extracts user-friendly message from any error. */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}