// TVLT1 encrypted index payload: header, HKDF-derived key, AES-256-GCM seal/open.
import { CryptoValidator } from './validator';
import {
  KEY_SIZE,
  SALT_SIZE,
  IV_SIZE,
  TAG_SIZE,
  INDEX_MAGIC,
  INDEX_HEADER_MIN,
  INDEX_HKDF_INFO,
} from './constants';
import type { IndexSlices } from './types';
import type { IndexJson } from '../index-store';
import {
  validateRustIndexDecryptionShadow,
  validateRustIndexEncryptionShadow,
} from './index-shadow';
import {
  decryptIndexPayloadWithRustRead,
  isRustIndexReadEnabled,
} from './index-read';
import {
  encryptIndexPayloadWithRustWrite,
  isRustIndexWriteEnabled,
} from './index-write';
// Types are re-exported from index-store barrel
import {
  compressIndexPayload,
  compressIndexPayloadAsync,
  decompressIndexPayload,
  decompressIndexPayloadAsync,
} from '../compressed-index';

const crypto = require('node:crypto') as typeof import('node:crypto');

export class IndexPayloadCipher {
  static deriveIndexKey(masterKey: Buffer | Uint8Array, salt: Buffer | Uint8Array): Buffer {
    const raw = crypto.hkdfSync('sha256', masterKey, salt, INDEX_HKDF_INFO, KEY_SIZE);
    return Buffer.from(raw);
  }

  static isEncryptedIndexPayload(buf: unknown): boolean {
    if (!Buffer.isBuffer(buf) && !ArrayBuffer.isView(buf)) return false;

    const b = CryptoValidator.toBuffer(buf, 'buf');
    return b.length >= INDEX_HEADER_MIN && b.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC);
  }

  static encryptIndexPayload(masterKey: Buffer | Uint8Array, jsonObj: unknown): Buffer {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const jsonText = JSON.stringify(jsonObj);
    if (typeof jsonText !== 'string') {
      throw new TypeError('jsonObj não é serializável em JSON');
    }

    const plain = compressIndexPayload(Buffer.from(jsonText, 'utf8'));
    const salt = crypto.randomBytes(SALT_SIZE);
    const iv = crypto.randomBytes(IV_SIZE);
    const aad = Buffer.concat([INDEX_MAGIC, salt]);
    const indexKey = IndexPayloadCipher.deriveIndexKey(mk, salt);

    return IndexPayloadCipher._sealIndex(indexKey, salt, iv, aad, plain);
  }

  static async encryptIndexPayloadAsync(masterKey: Buffer | Uint8Array, jsonObj: unknown): Promise<Buffer> {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const jsonText = JSON.stringify(jsonObj);
    if (typeof jsonText !== 'string') {
      throw new TypeError('jsonObj não é serializável em JSON');
    }

    const encryptWithTypeScript = async (): Promise<Buffer> => {
      const plain = await compressIndexPayloadAsync(Buffer.from(jsonText, 'utf8'));
      const salt = crypto.randomBytes(SALT_SIZE);
      const iv = crypto.randomBytes(IV_SIZE);
      const aad = Buffer.concat([INDEX_MAGIC, salt]);
      const indexKey = IndexPayloadCipher.deriveIndexKey(mk, salt);
      return IndexPayloadCipher._sealIndex(indexKey, salt, iv, aad, plain);
    };

    if (isRustIndexWriteEnabled()) {
      return encryptIndexPayloadWithRustWrite(
        mk,
        jsonObj,
        encryptWithTypeScript,
        (payload) => IndexPayloadCipher.decryptIndexPayloadAsync(mk, payload),
      );
    }

    const encrypted = await encryptWithTypeScript();
    await validateRustIndexEncryptionShadow(
      mk,
      jsonText,
      encrypted,
      (payload) => IndexPayloadCipher.decryptIndexPayloadAsync(mk, payload),
    );
    return encrypted;
  }

  static _sealIndex(indexKey: Buffer, salt: Buffer, iv: Buffer, aad: Buffer, plain: Buffer): Buffer {
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', indexKey, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([INDEX_MAGIC, salt, iv, ct, tag]);
    } finally {
      indexKey.fill(0);
      plain.fill(0);
    }
  }

  static decryptIndexPayload(masterKey: Buffer | Uint8Array, buf: unknown): IndexJson {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const data = CryptoValidator.toBuffer(buf, 'buf');
    if (data.length < INDEX_HEADER_MIN) {
      throw new Error('Payload de índice truncado');
    }
    if (!data.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC)) {
      throw new Error('Cabeçalho de índice inválido (esperado TVLT1)');
    }

    const slices = IndexPayloadCipher._sliceIndexBuffer(data);
    const indexKey = IndexPayloadCipher.deriveIndexKey(mk, slices.salt);
    return IndexPayloadCipher._openIndex(indexKey, slices);
  }

  static async decryptIndexPayloadAsync(masterKey: Buffer | Uint8Array, buf: unknown): Promise<IndexJson> {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const data = CryptoValidator.toBuffer(buf, 'buf');
    if (data.length < INDEX_HEADER_MIN) {
      throw new Error('Payload de índice truncado');
    }
    if (!data.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC)) {
      throw new Error('Cabeçalho de índice inválido (esperado TVLT1)');
    }

    const decryptWithTypeScript = async (): Promise<IndexJson> => {
      const slices = IndexPayloadCipher._sliceIndexBuffer(data);
      const indexKey = IndexPayloadCipher.deriveIndexKey(mk, slices.salt);
      return IndexPayloadCipher._openIndexAsync(indexKey, slices);
    };
    const result = await decryptIndexPayloadWithRustRead(mk, data, decryptWithTypeScript);
    if (!isRustIndexReadEnabled()) {
      await validateRustIndexDecryptionShadow(mk, result, data);
    }
    return result;
  }

  static _sliceIndexBuffer(data: Buffer): IndexSlices {
    let off = INDEX_MAGIC.length;
    const salt = data.subarray(off, off + SALT_SIZE);
    off += SALT_SIZE;
    const iv = data.subarray(off, off + IV_SIZE);
    off += IV_SIZE;
    const ct = data.subarray(off, data.length - TAG_SIZE);
    const tag = data.subarray(data.length - TAG_SIZE);
    const aad = Buffer.concat([INDEX_MAGIC, salt]);
    return { salt, iv, ct, tag, aad };
  }

  static _openIndex(indexKey: Buffer, { iv, ct, tag, aad }: IndexSlices): IndexJson {
    let plain: Buffer | undefined;
    let decompressed: Buffer | undefined;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', indexKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      decompressed = decompressIndexPayload(plain);
      return JSON.parse(decompressed.toString('utf8')) as IndexJson;
    } finally {
      indexKey.fill(0);
      plain?.fill(0);
      if (decompressed !== plain) decompressed?.fill(0);
    }
  }
  static async _openIndexAsync(indexKey: Buffer, { iv, ct, tag, aad }: IndexSlices): Promise<IndexJson> {
    let plain: Buffer | undefined;
    let decompressed: Buffer | undefined;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', indexKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      decompressed = await decompressIndexPayloadAsync(plain);
      return JSON.parse(decompressed.toString('utf8')) as IndexJson;
    } finally {
      indexKey.fill(0);
      plain?.fill(0);
      if (decompressed !== plain) decompressed?.fill(0);
    }
  }
}

// Semantic English functions & compatibility aliases
export const isEncryptedIndexPayload = IndexPayloadCipher.isEncryptedIndexPayload;
export const encryptIndexPayload = IndexPayloadCipher.encryptIndexPayload;
export const encryptIndexPayloadAsync = IndexPayloadCipher.encryptIndexPayloadAsync;
export const decryptIndexPayload = IndexPayloadCipher.decryptIndexPayload;
export const decryptIndexPayloadAsync = IndexPayloadCipher.decryptIndexPayloadAsync;