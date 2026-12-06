// Master-key derivation (scrypt KDF) and key-check verifier.
import { CryptoValidator } from './validator';
import {
  KEY_SIZE,
  IV_SIZE,
  TAG_SIZE,
  SALT_SIZE,
  KEYCHECK_PLAINTEXT,
  KEYCHECK_AAD,
} from './constants';
import type { ScryptParams, ScryptParamsInput, KeyCheck, KeyCheckRaw } from './types';

const crypto = require('node:crypto') as typeof import('node:crypto');

export class MasterKeyManager {
  static generateSalt(length = SALT_SIZE): Buffer {
    if (!Number.isInteger(length) || length < 16) {
      throw new RangeError('Tamanho de salt deve ser inteiro >= 16');
    }
    return crypto.randomBytes(length);
  }

  static async deriveMasterKey(
    password: string | Buffer | Uint8Array,
    salt: Buffer | Uint8Array,
    params: ScryptParamsInput = {},
  ): Promise<Buffer> {
    const passBuf = typeof password === 'string'
      ? Buffer.from(password, 'utf8')
      : CryptoValidator.toBuffer(password, 'password');

    if (passBuf.length === 0) {
      throw new Error('Senha mestra não pode ser vazia');
    }

    const saltBuf = CryptoValidator.toBuffer(salt, 'salt');
    if (saltBuf.length < 16) {
      throw new RangeError('salt deve ter pelo menos 16 bytes');
    }

    const validated = CryptoValidator.assertScryptParams(params);
    const minMem = 128 * validated.N * validated.r * 2;
    const maxmem = Math.max(params.maxmem ?? 0, minMem, 64 * 1024 * 1024);

    return MasterKeyManager._runScrypt(passBuf, saltBuf, validated, maxmem);
  }

  static _runScrypt(passBuf: Buffer, saltBuf: Buffer, { N, r, p }: ScryptParams, maxmem: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      crypto.scrypt(passBuf, saltBuf, KEY_SIZE, { N, r, p, maxmem }, (err, derived) => {
        if (err) return reject(err);
        resolve(derived);
      });
    });
  }

  static createKeyCheck(masterKey: Buffer | Uint8Array): KeyCheck {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const iv = crypto.randomBytes(IV_SIZE);
    const cipher = crypto.createCipheriv('aes-256-gcm', mk, iv);
    cipher.setAAD(KEYCHECK_AAD);
    const ct = Buffer.concat([cipher.update(KEYCHECK_PLAINTEXT), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    };
  }

  static verifyMasterKey(masterKey: Buffer | Uint8Array, keyCheck: unknown): boolean {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    if (!keyCheck || typeof keyCheck !== 'object') return false;
    const kc = keyCheck as KeyCheckRaw;
    if (kc.v !== undefined && kc.v !== 1) return false;

    return MasterKeyManager._tryVerifyKeyCheck(mk, kc);
  }

  static _tryVerifyKeyCheck(mk: Buffer, keyCheck: KeyCheckRaw): boolean {
    try {
      const iv = CryptoValidator.decodeField(keyCheck.iv, 'iv');
      const tag = CryptoValidator.decodeField(keyCheck.tag, 'tag');
      const ct = CryptoValidator.decodeField(keyCheck.ct, 'ct');
      if (iv.length !== IV_SIZE || tag.length !== TAG_SIZE) return false;

      const decipher = crypto.createDecipheriv('aes-256-gcm', mk, iv);
      decipher.setAAD(KEYCHECK_AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      return plain.length === KEYCHECK_PLAINTEXT.length && crypto.timingSafeEqual(plain, KEYCHECK_PLAINTEXT);
    } catch {
      return false;
    }
  }
}

// Semantic English functions & compatibility aliases
export const generateSalt = MasterKeyManager.generateSalt;
export const deriveMasterKey = MasterKeyManager.deriveMasterKey;
export const createKeyCheck = MasterKeyManager.createKeyCheck;
export const verifyMasterKey = MasterKeyManager.verifyMasterKey;