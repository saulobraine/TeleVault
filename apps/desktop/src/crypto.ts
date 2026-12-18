// TeleVault Cryptographic Core (native node:crypto, zero external dependencies).
// Blocks aligned to 1 MiB (1,048,576 B) for direct compatibility with MTProto upload.GetFile.
// Barrel export for all crypto modules.

// Constants
export {
  ENC_BLOCK_SIZE,
  IV_SIZE,
  TAG_SIZE,
  OVERHEAD,
  PLAIN_BLOCK_SIZE,
  KEY_SIZE,
  SALT_SIZE,
  INDEX_MAGIC,
  INDEX_HEADER_MIN,
  INDEX_HKDF_INFO,
  KEYCHECK_PLAINTEXT,
  KEYCHECK_AAD,
  KEYEXPORT_AAD,
  VAULT_KEY_FORMAT,
  MAX_KEY_PAYLOAD_BYTES,
  DEFAULT_SCRYPT_PARAMS,
} from './crypto/constants';

// Types
export type {
  ScryptParams,
  ScryptParamsInput,
  EncryptedEnvelope,
  KeyCheck,
  VaultMeta,
  VaultMetaValidated,
  KeyCheckRaw,
  BlockMetaInput,
  BlockAadMeta,
  BlockDescriptor,
  PlainRangeMap,
  BlockEncryptorOptions,
  IndexSlices,
  OuterKeyPayload,
  InnerKeyPayload,
  ImportedVaultKey,
  BlockEncryptStream,
} from './crypto/types';

// Classes
export { CryptoValidator } from './crypto/validator';
export { MasterKeyManager } from './crypto/master-key';
export { FileKeyEnvelope } from './crypto/file-key';
export { BlockCipher } from './crypto/block-cipher';
export { ChunkBuffer } from './crypto/chunk-buffer';
export { BlockChunkEncryptor } from './crypto/encryptor';
export { BlockRangeMapper } from './crypto/range-mapper';
export { IndexPayloadCipher } from './crypto/index-cipher';
export { VaultKeyExporter } from './crypto/key-exporter';

// High-level facade (VaultCrypto)
import {
  ENC_BLOCK_SIZE,
  IV_SIZE,
  TAG_SIZE,
  OVERHEAD,
  PLAIN_BLOCK_SIZE,
  KEY_SIZE,
  SALT_SIZE,
  INDEX_MAGIC,
  DEFAULT_SCRYPT_PARAMS,
} from './crypto/constants';
import { CryptoValidator } from './crypto/validator';
import { MasterKeyManager } from './crypto/master-key';
import { FileKeyEnvelope } from './crypto/file-key';
import { BlockCipher } from './crypto/block-cipher';
import { BlockChunkEncryptor } from './crypto/encryptor';
import { BlockRangeMapper } from './crypto/range-mapper';
import { IndexPayloadCipher } from './crypto/index-cipher';
import { VaultKeyExporter } from './crypto/key-exporter';
import type {
  ScryptParams,
  ScryptParamsInput,
  EncryptedEnvelope,
  KeyCheck,
  VaultMeta,
  BlockAadMeta,
  PlainRangeMap,
  BlockEncryptorOptions,
  ImportedVaultKey,
  BlockEncryptStream,
} from './crypto/types';

export class VaultCrypto {
  static get ENC_BLOCK_SIZE(): number { return ENC_BLOCK_SIZE; }
  static get IV_SIZE(): number { return IV_SIZE; }
  static get TAG_SIZE(): number { return TAG_SIZE; }
  static get OVERHEAD(): number { return OVERHEAD; }
  static get PLAIN_BLOCK_SIZE(): number { return PLAIN_BLOCK_SIZE; }
  static get KEY_SIZE(): number { return KEY_SIZE; }
  static get SALT_SIZE(): number { return SALT_SIZE; }
  static get INDEX_MAGIC(): Buffer { return INDEX_MAGIC; }
  static get DEFAULT_SCRYPT_PARAMS(): Readonly<ScryptParams> { return DEFAULT_SCRYPT_PARAMS; }

  static assertScryptParams(params: ScryptParamsInput): ScryptParams {
    return CryptoValidator.assertScryptParams(params);
  }
  static sanitizeVaultMeta(vaultMeta: unknown): VaultMeta {
    return CryptoValidator.sanitizeVaultMeta(vaultMeta);
  }
  static generateSalt(length?: number): Buffer { return MasterKeyManager.generateSalt(length); }
  static deriveMasterKey(password: string | Buffer | Uint8Array, salt: Buffer | Uint8Array, params?: ScryptParamsInput): Promise<Buffer> {
    return MasterKeyManager.deriveMasterKey(password, salt, params);
  }
  static createKeyCheck(masterKey: Buffer | Uint8Array): KeyCheck {
    return MasterKeyManager.createKeyCheck(masterKey);
  }
  static verifyMasterKey(masterKey: Buffer | Uint8Array, keyCheck: KeyCheck | null | undefined): boolean {
    return MasterKeyManager.verifyMasterKey(masterKey, keyCheck);
  }
  static generateFileKey(): Buffer { return FileKeyEnvelope.generateFileKey(); }
  static wrapFileKey(masterKey: Buffer | Uint8Array, fileKey: Buffer | Uint8Array, fileId: string): EncryptedEnvelope {
    return FileKeyEnvelope.wrapFileKey(masterKey, fileKey, fileId);
  }
  static unwrapFileKey(masterKey: Buffer | Uint8Array, wrappedObj: EncryptedEnvelope, fileId: string): Buffer {
    return FileKeyEnvelope.unwrapFileKey(masterKey, wrappedObj, fileId);
  }
  static buildBlockAad(meta: BlockAadMeta): Buffer { return BlockCipher.buildBlockAad(meta); }
  static encryptBlock(fileKey: Buffer | Uint8Array, plainBuf: Buffer | Uint8Array, meta: BlockAadMeta): Buffer {
    return BlockCipher.encryptBlock(fileKey, plainBuf, meta);
  }
  static decryptBlock(fileKey: Buffer | Uint8Array, encBuf: Buffer | Uint8Array, meta: BlockAadMeta): Buffer {
    return BlockCipher.decryptBlock(fileKey, encBuf, meta);
  }
  static createBlockEncryptStream(opts: BlockEncryptorOptions): BlockEncryptStream {
    return BlockChunkEncryptor.createEncryptStream(opts);
  }
  static encryptedSizeForPlain(plainSize: number): number { return BlockRangeMapper.encryptedSizeForPlain(plainSize); }
  static plainToEncryptedOffset(plainOffset: number): number { return BlockRangeMapper.plainToEncryptedOffset(plainOffset); }
  static mapPlainRange(start: number, end: number, totalPlainSize?: number): PlainRangeMap {
    return BlockRangeMapper.mapPlainRange(start, end, totalPlainSize);
  }
  static isEncryptedIndexPayload(buf: unknown): boolean { return IndexPayloadCipher.isEncryptedIndexPayload(buf); }
  static encryptIndexPayload(masterKey: Buffer | Uint8Array, jsonObj: unknown): Buffer {
    return IndexPayloadCipher.encryptIndexPayload(masterKey, jsonObj);
  }
  static encryptIndexPayloadAsync(masterKey: Buffer | Uint8Array, jsonObj: unknown): Promise<Buffer> {
    return IndexPayloadCipher.encryptIndexPayloadAsync(masterKey, jsonObj);
  }
  static decryptIndexPayload(masterKey: Buffer | Uint8Array, buf: Buffer | Uint8Array): unknown {
    return IndexPayloadCipher.decryptIndexPayload(masterKey, buf);
  }
  static decryptIndexPayloadAsync(masterKey: Buffer | Uint8Array, buf: Buffer | Uint8Array): Promise<unknown> {
    return IndexPayloadCipher.decryptIndexPayloadAsync(masterKey, buf);
  }
  static exportVaultKeyPayload(masterKey: Buffer | Uint8Array, vaultMeta: VaultMeta, exportPassword?: string | null): Promise<string> {
    return VaultKeyExporter.exportVaultKeyPayload(masterKey, vaultMeta, exportPassword);
  }
  static importVaultKeyPayload(rawInput: string | Buffer | Uint8Array, exportPassword?: string | null): Promise<ImportedVaultKey> {
    return VaultKeyExporter.importVaultKeyPayload(rawInput, exportPassword);
  }
}

// Compatibility aliases (semantic English function exports)
export const assertScryptParams = CryptoValidator.assertScryptParams;
export const sanitizeVaultMeta = CryptoValidator.sanitizeVaultMeta;
export const generateSalt = MasterKeyManager.generateSalt;
export const deriveMasterKey = MasterKeyManager.deriveMasterKey;
export const createKeyCheck = MasterKeyManager.createKeyCheck;
export const verifyMasterKey = MasterKeyManager.verifyMasterKey;
export const generateFileKey = FileKeyEnvelope.generateFileKey;
export const wrapFileKey = FileKeyEnvelope.wrapFileKey;
export const unwrapFileKey = FileKeyEnvelope.unwrapFileKey;
export const buildBlockAad = BlockCipher.buildBlockAad;
export const encryptBlock = BlockCipher.encryptBlock;
export const decryptBlock = BlockCipher.decryptBlock;
export const ChunkEncryptor = BlockChunkEncryptor;
export const createBlockEncryptStream = BlockChunkEncryptor.createEncryptStream;
export const encryptedSizeForPlain = BlockRangeMapper.encryptedSizeForPlain;
export const plainToEncryptedOffset = BlockRangeMapper.plainToEncryptedOffset;
export const mapPlainRange = BlockRangeMapper.mapPlainRange;
export const isEncryptedIndexPayload = IndexPayloadCipher.isEncryptedIndexPayload;
export const encryptIndexPayload = IndexPayloadCipher.encryptIndexPayload;
export const encryptIndexPayloadAsync = IndexPayloadCipher.encryptIndexPayloadAsync;
export const decryptIndexPayload = IndexPayloadCipher.decryptIndexPayload;
export const decryptIndexPayloadAsync = IndexPayloadCipher.decryptIndexPayloadAsync;
export const exportVaultKeyPayload = VaultKeyExporter.exportVaultKeyPayload;
export const importVaultKeyPayload = VaultKeyExporter.importVaultKeyPayload;