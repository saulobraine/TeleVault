// File key envelope: wrap/unwrap file keys with AES-256-GCM bound to fileId.

import crypto from 'node:crypto';
import { KEY_SIZE, IV_SIZE, TAG_SIZE } from './constants';
import { CryptoValidator } from './validator';
import type { EncryptedEnvelope } from './types';

export class FileKeyEnvelope {
  static generateFileKey(): Buffer {
    return crypto.randomBytes(KEY_SIZE);
  }

  static buildAad(fileId: string): Buffer {
    CryptoValidator.assertFileId(fileId);
    return Buffer.from(`televault:fk:${fileId}`, 'utf8');
  }

  static wrapFileKey(masterKey: Buffer | Uint8Array, fileKey: Buffer | Uint8Array, fileId: string): EncryptedEnvelope {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const fk = CryptoValidator.assertKey32(fileKey, 'fileKey');
    const aad = FileKeyEnvelope.buildAad(fileId);
    const iv = crypto.randomBytes(IV_SIZE);
    const cipher = crypto.createCipheriv('aes-256-gcm', mk, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(fk), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    };
  }

  static unwrapFileKey(masterKey: Buffer | Uint8Array, wrappedObj: EncryptedEnvelope, fileId: string): Buffer {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const aad = FileKeyEnvelope.buildAad(fileId);
    FileKeyEnvelope._assertEnvelopeObject(wrappedObj);
    const iv = CryptoValidator.decodeField(wrappedObj.iv, 'iv');
    const tag = CryptoValidator.decodeField(wrappedObj.tag, 'tag');
    const ct = CryptoValidator.decodeField(wrappedObj.ct, 'ct');
    if (iv.length !== IV_SIZE) throw new RangeError(`IV deve ter ${IV_SIZE} bytes`);
    if (tag.length !== TAG_SIZE) throw new RangeError(`Tag deve ter ${TAG_SIZE} bytes`);
    return FileKeyEnvelope._decryptKey(mk, iv, tag, ct, aad);
  }

  static _assertEnvelopeObject(wrappedObj: unknown): void {
    if (!wrappedObj || typeof wrappedObj !== 'object') {
      throw new TypeError('wrappedObj deve ser um objeto válido');
    }
    const obj = wrappedObj as Record<string, unknown>;
    if (obj.v !== undefined && obj.v !== 1) {
      throw new Error(`Versão de envelope não suportada: ${obj.v}`);
    }
  }

  static _decryptKey(mk: Buffer, iv: Buffer, tag: Buffer, ct: Buffer, aad: Buffer): Buffer {
    const decipher = crypto.createDecipheriv('aes-256-gcm', mk, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const fk = Buffer.concat([decipher.update(ct), decipher.final()]);
    if (fk.length !== KEY_SIZE) {
      throw new Error('Tamanho inválido de fileKey decifrada');
    }
    return fk;
  }
}