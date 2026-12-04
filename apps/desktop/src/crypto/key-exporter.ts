// TVKEY1 vault-key export/import (plain or password-encrypted transport).
import { CryptoValidator } from './validator';
import { MasterKeyManager } from './master-key';
import {
  KEY_SIZE,
  SALT_SIZE,
  IV_SIZE,
  TAG_SIZE,
  KEYEXPORT_AAD,
  VAULT_KEY_FORMAT,
  MAX_KEY_PAYLOAD_BYTES,
  DEFAULT_SCRYPT_PARAMS,
} from './constants';
import type {
  ScryptParams,
  ScryptParamsInput,
  VaultMeta,
  ImportedVaultKey,
  OuterKeyPayload,
  InnerKeyPayload,
} from './types';

const crypto = require('node:crypto') as typeof import('node:crypto');

export class VaultKeyExporter {
  static async exportVaultKeyPayload(masterKey: Buffer | Uint8Array, vaultMeta: unknown, exportPassword?: unknown): Promise<string> {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const sanitizedVault = CryptoValidator.sanitizeVaultMeta(vaultMeta);
    if (exportPassword !== undefined && exportPassword !== null && typeof exportPassword !== 'string') {
      throw new TypeError('exportPassword deve ser uma string');
    }

    const createdAt = new Date().toISOString();
    if (typeof exportPassword === 'string' && exportPassword.length > 0) {
      return VaultKeyExporter._exportEncrypted(mk, sanitizedVault, exportPassword, createdAt);
    }

    return JSON.stringify({
      format: VAULT_KEY_FORMAT,
      encrypted: false,
      createdAt,
      masterKey: mk.toString('base64'),
      vault: sanitizedVault,
    }, null, 2);
  }

  static async _exportEncrypted(mk: Buffer, sanitizedVault: VaultMeta, exportPassword: string, createdAt: string): Promise<string> {
    const salt = MasterKeyManager.generateSalt(SALT_SIZE);
    const scryptParams = { ...DEFAULT_SCRYPT_PARAMS };
    const transportKey = await MasterKeyManager.deriveMasterKey(exportPassword, salt, scryptParams);

    try {
      return VaultKeyExporter._sealExportPayload(mk, sanitizedVault, transportKey, salt, scryptParams, createdAt);
    } finally {
      transportKey.fill(0);
    }
  }

  static _sealExportPayload(
    mk: Buffer,
    sanitizedVault: VaultMeta,
    transportKey: Buffer,
    salt: Buffer,
    scryptParams: ScryptParams,
    createdAt: string,
  ): string {
    const innerPlain = Buffer.from(JSON.stringify({
      masterKey: mk.toString('base64'),
      vault: sanitizedVault,
    }), 'utf8');
    const iv = crypto.randomBytes(IV_SIZE);
    const cipher = crypto.createCipheriv('aes-256-gcm', transportKey, iv);
    cipher.setAAD(KEYEXPORT_AAD);
    const ct = Buffer.concat([cipher.update(innerPlain), cipher.final()]);
    const tag = cipher.getAuthTag();

    return JSON.stringify({
      format: VAULT_KEY_FORMAT,
      encrypted: true,
      createdAt,
      kdf: { salt: salt.toString('base64'), scryptParams },
      cipher: { iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64') },
    }, null, 2);
  }

  static async importVaultKeyPayload(rawInput: unknown, exportPassword?: unknown): Promise<ImportedVaultKey> {
    const jsonStr = VaultKeyExporter._readRawPayload(rawInput);
    const obj = VaultKeyExporter._parseOuterPayload(jsonStr);

    let masterKey: Buffer | null = null;
    try {
      const extracted = obj.encrypted
        ? await VaultKeyExporter._extractEncryptedPayload(obj, exportPassword)
        : VaultKeyExporter._extractPlainPayload(obj);

      masterKey = extracted.masterKey;
      VaultKeyExporter._verifyImportedKey(masterKey, extracted.vault);
      return { masterKey, vault: extracted.vault, encrypted: !!obj.encrypted };
    } catch (err) {
      if (Buffer.isBuffer(masterKey)) masterKey.fill(0);
      throw err;
    }
  }

  static _readRawPayload(rawInput: unknown): string {
    if (typeof rawInput === 'string') {
      if (Buffer.byteLength(rawInput, 'utf8') > MAX_KEY_PAYLOAD_BYTES) {
        throw new Error('Arquivo de chave excede o limite de 1 MiB.');
      }
      return rawInput;
    }
    if (Buffer.isBuffer(rawInput) || ArrayBuffer.isView(rawInput)) {
      const rawBuf = CryptoValidator.toBuffer(rawInput, 'rawInput');
      if (rawBuf.length > MAX_KEY_PAYLOAD_BYTES) {
        throw new Error('Arquivo de chave excede o limite de 1 MiB.');
      }
      return rawBuf.toString('utf8');
    }
    throw new TypeError('rawInput deve ser uma string JSON ou Buffer');
  }

  static _parseOuterPayload(jsonStr: string): OuterKeyPayload {
    let obj: unknown;
    try {
      obj = JSON.parse(jsonStr);
    } catch {
      throw new Error('Arquivo de chave inválido (JSON malformado).');
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || (obj as OuterKeyPayload).format !== VAULT_KEY_FORMAT) {
      throw new Error('Formato de arquivo de chave inválido (esperado TVKEY1).');
    }
    const typed = obj as OuterKeyPayload;
    if (typeof typed.encrypted !== 'boolean') {
      throw new Error('Arquivo de chave inválido (campo encrypted ausente ou inválido).');
    }
    return typed;
  }

  static async _extractEncryptedPayload(obj: OuterKeyPayload, exportPassword: unknown): Promise<{ masterKey: Buffer; vault: VaultMeta | null }> {
    if (typeof exportPassword !== 'string' || exportPassword.length === 0) {
      throw Object.assign(new Error('Este arquivo de chave está protegido por senha.'), {
        code: 'EXPORT_PASSWORD_REQUIRED',
      });
    }
    if (!obj.kdf || typeof obj.kdf !== 'object' || !obj.cipher || typeof obj.cipher !== 'object') {
      throw new Error('Arquivo de chave cifrado incompleto (kdf/cipher ausentes).');
    }

    const kdf = obj.kdf as { salt?: unknown; scryptParams?: unknown };
    const cipher = obj.cipher as { iv?: unknown; tag?: unknown; ct?: unknown };
    const salt = CryptoValidator.decodeField(kdf.salt, 'kdf.salt');
    const scryptParams = CryptoValidator.assertScryptParams((kdf.scryptParams as ScryptParamsInput) ?? DEFAULT_SCRYPT_PARAMS);
    const iv = CryptoValidator.decodeField(cipher.iv, 'cipher.iv');
    const tag = CryptoValidator.decodeField(cipher.tag, 'cipher.tag');
    const ct = CryptoValidator.decodeField(cipher.ct, 'cipher.ct');
    if (iv.length !== IV_SIZE || tag.length !== TAG_SIZE) {
      throw new Error('Parâmetros criptográficos inválidos no arquivo de chave.');
    }

    const transportKey = await MasterKeyManager.deriveMasterKey(exportPassword, salt, scryptParams);
    const plainBuf = VaultKeyExporter._decryptTransportPayload(transportKey, iv, tag, ct);
    return VaultKeyExporter._parseInnerPayload(plainBuf);
  }

  static _decryptTransportPayload(transportKey: Buffer, iv: Buffer, tag: Buffer, ct: Buffer): Buffer {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', transportKey, iv);
      decipher.setAAD(KEYEXPORT_AAD);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new Error('Senha de importação incorreta ou arquivo de chave corrompido.');
    } finally {
      transportKey.fill(0);
    }
  }

  static _parseInnerPayload(plainBuf: Buffer): { masterKey: Buffer; vault: VaultMeta | null } {
    let inner: unknown;
    try {
      inner = JSON.parse(plainBuf.toString('utf8'));
    } catch {
      throw new Error('Payload interno do arquivo de chave inválido.');
    } finally {
      plainBuf.fill(0);
    }

    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      throw new Error('Payload interno do arquivo de chave incompleto.');
    }
    const typed = inner as InnerKeyPayload;
    if (typeof typed.masterKey !== 'string' || typed.masterKey.length === 0) {
      throw new Error('Payload interno do arquivo de chave incompleto.');
    }
    return {
      masterKey: Buffer.from(typed.masterKey, 'base64'),
      vault: typed.vault ? CryptoValidator.sanitizeVaultMeta(typed.vault) : null,
    };
  }

  static _extractPlainPayload(obj: OuterKeyPayload): { masterKey: Buffer; vault: VaultMeta | null } {
    if (typeof obj.masterKey !== 'string' || obj.masterKey.length === 0) {
      throw new Error('Arquivo de chave inválido (masterKey ausente).');
    }
    return {
      masterKey: Buffer.from(obj.masterKey, 'base64'),
      vault: obj.vault ? CryptoValidator.sanitizeVaultMeta(obj.vault) : null,
    };
  }

  static _verifyImportedKey(masterKey: Buffer, vault: VaultMeta | null): void {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_SIZE) {
      throw new Error(`masterKey inválida no arquivo de chave (esperado ${KEY_SIZE} bytes).`);
    }
    if (vault && vault.keyCheck && !MasterKeyManager.verifyMasterKey(masterKey, vault.keyCheck)) {
      throw new Error('A chave importada não corresponde ao verificador (keyCheck) do cofre.');
    }
  }
}

// Semantic English functions & compatibility aliases
export const exportVaultKeyPayload = VaultKeyExporter.exportVaultKeyPayload;
export const importVaultKeyPayload = VaultKeyExporter.importVaultKeyPayload;