// Per-block AES-256-GCM encryption/decryption with AAD bound to fileId, partIndex, blockIndex, plainLen.

import crypto from 'node:crypto';
import {
  ENC_BLOCK_SIZE,
  IV_SIZE,
  TAG_SIZE,
  OVERHEAD,
  PLAIN_BLOCK_SIZE,
  KEY_SIZE,
} from './constants';
import { CryptoValidator } from './validator';
import type { BlockAadMeta } from './types';

export class BlockCipher {
  static buildBlockAad(meta: BlockAadMeta): Buffer {
    const { fileId, partIndex = 0, blockIndex, plainLen } = meta;
    CryptoValidator.assertFileId(fileId);
    const pIdx = CryptoValidator.assertUint32(partIndex, 'partIndex');
    const bIdx = CryptoValidator.assertUint32(blockIndex, 'blockIndex');
    const pLen = CryptoValidator.assertUint32(plainLen, 'plainLen');
    if (pLen < 1 || pLen > PLAIN_BLOCK_SIZE) {
      throw new RangeError(`plainLen fora do intervalo [1, ${PLAIN_BLOCK_SIZE}]: ${pLen}`);
    }
    const idBuf = Buffer.from(fileId, 'utf8');
    const aad = Buffer.allocUnsafe(4 + idBuf.length + 12);
    aad.writeUInt32BE(idBuf.length, 0);
    idBuf.copy(aad, 4);
    const off = 4 + idBuf.length;
    aad.writeUInt32BE(pIdx, off);
    aad.writeUInt32BE(bIdx, off + 4);
    aad.writeUInt32BE(pLen, off + 8);
    return aad;
  }

  static encryptBlock(fileKey: Buffer | Uint8Array, plainBuf: Buffer | Uint8Array, meta: BlockAadMeta): Buffer {
    const fk = CryptoValidator.assertKey32(fileKey, 'fileKey');
    const plain = CryptoValidator.toBuffer(plainBuf, 'plainBuf');
    if (plain.length < 1 || plain.length > PLAIN_BLOCK_SIZE) {
      throw new RangeError(`Bloco em claro deve ter entre 1 e ${PLAIN_BLOCK_SIZE} bytes (recebido: ${plain.length})`);
    }
    // The AAD binds the block's own plaintext length; callers may omit it.
    const aad = BlockCipher.buildBlockAad({ ...meta, plainLen: meta.plainLen ?? plain.length });
    const iv = crypto.randomBytes(IV_SIZE);
    const cipher = crypto.createCipheriv('aes-256-gcm', fk, iv);
    cipher.setAAD(aad);
    const ct = cipher.update(plain);
    const final = cipher.final();
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, ct, final, tag], OVERHEAD + plain.length);
  }

  static decryptBlock(fileKey: Buffer | Uint8Array, encBuf: Buffer | Uint8Array, meta: BlockAadMeta): Buffer {
    const fk = CryptoValidator.assertKey32(fileKey, 'fileKey');
    const enc = CryptoValidator.toBuffer(encBuf, 'encBuf');
    if (enc.length <= OVERHEAD || enc.length > ENC_BLOCK_SIZE) {
      throw new RangeError(`Bloco cifrado deve ter entre ${OVERHEAD + 1} e ${ENC_BLOCK_SIZE} bytes (recebido: ${enc.length})`);
    }
    const iv = enc.subarray(0, IV_SIZE);
    const ct = enc.subarray(IV_SIZE, enc.length - TAG_SIZE);
    const tag = enc.subarray(enc.length - TAG_SIZE);
    const aad = BlockCipher.buildBlockAad({ ...meta, plainLen: ct.length });
    const decipher = crypto.createDecipheriv('aes-256-gcm', fk, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}