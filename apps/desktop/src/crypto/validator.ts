// Input validation and sanitization for cryptographic operations.

import {
  KEY_SIZE,
  IV_SIZE,
  TAG_SIZE,
  PLAIN_BLOCK_SIZE,
  ENC_BLOCK_SIZE,
  DEFAULT_SCRYPT_PARAMS,
} from './constants';
import type {
  ScryptParams,
  ScryptParamsInput,
  VaultMeta,
  VaultMetaValidated,
  KeyCheckRaw,
  KeyCheck,
  BlockAadMeta,
} from './types';

export class CryptoValidator {
  static toBuffer(input: unknown, name: string): Buffer {
    if (Buffer.isBuffer(input)) return input;
    if (ArrayBuffer.isView(input)) {
      return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError(`${name} deve ser um Buffer ou Uint8Array`);
  }

  static assertKey32(key: unknown, name = 'chave'): Buffer {
    const buf = CryptoValidator.toBuffer(key, name);
    if (buf.length !== KEY_SIZE) {
      throw new RangeError(`${name} deve ter exatamente ${KEY_SIZE} bytes (recebido: ${buf.length})`);
    }
    return buf;
  }

  static assertUint32(value: unknown, name: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`${name} deve ser um inteiro uint32 válido`);
    }
    return value;
  }

  static assertFileId(fileId: unknown): string {
    if (typeof fileId !== 'string' || fileId.length === 0) {
      throw new TypeError('fileId deve ser uma string não vazia');
    }
    return fileId;
  }

  static decodeField(val: unknown, name: string): Buffer {
    if (Buffer.isBuffer(val)) return val;
    if (ArrayBuffer.isView(val)) return CryptoValidator.toBuffer(val, name);
    if (typeof val === 'string' && val.length > 0) return Buffer.from(val, 'base64');
    throw new TypeError(`${name} inválido`);
  }

  static assertScryptParams(params: unknown): ScryptParams {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new TypeError('scryptParams deve ser um objeto válido');
    }
    const input = params as ScryptParamsInput;
    const N = input.N ?? input.cost ?? DEFAULT_SCRYPT_PARAMS.N;
    const r = input.r ?? input.blockSize ?? DEFAULT_SCRYPT_PARAMS.r;
    const p = input.p ?? input.parallelization ?? DEFAULT_SCRYPT_PARAMS.p;
    CryptoValidator._assertScryptBounds(N, r, p);
    return { N, r, p };
  }

  static _assertScryptBounds(N: number, r: number, p: number): void {
    if (!Number.isInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0) {
      throw new RangeError('scrypt N deve ser potência de 2 entre 1024 e 131072');
    }
    if (!Number.isInteger(r) || r < 1 || r > 16) {
      throw new RangeError('scrypt r deve ser inteiro entre 1 e 16');
    }
    if (!Number.isInteger(p) || p < 1 || p > 4) {
      throw new RangeError('scrypt p deve ser inteiro entre 1 e 4');
    }
  }

  static assertVaultMeta(vaultMeta: unknown): VaultMetaValidated {
    if (!vaultMeta || typeof vaultMeta !== 'object' || Array.isArray(vaultMeta)) {
      throw new TypeError('vaultMeta deve ser um objeto válido');
    }
    const vm = vaultMeta as Record<string, unknown>;
    if (vm.v === undefined || vm.v === null) {
      throw new TypeError('vaultMeta.v é obrigatório');
    }
    if (typeof vm.salt !== 'string' || vm.salt.length === 0) {
      throw new TypeError('vaultMeta.salt é obrigatório');
    }
    if (!vm.scryptParams || typeof vm.scryptParams !== 'object') {
      throw new TypeError('vaultMeta.scryptParams é obrigatório');
    }
    if (!vm.keyCheck || typeof vm.keyCheck !== 'object') {
      throw new TypeError('vaultMeta.keyCheck é obrigatório');
    }
    return {
      v: vm.v,
      salt: vm.salt,
      scryptParams: vm.scryptParams as ScryptParamsInput,
      keyCheck: vm.keyCheck as KeyCheckRaw,
      updatedAt: vm.updatedAt as number | undefined,
    };
  }

  static sanitizeVaultMeta(vaultMeta: unknown): VaultMeta {
    const vm = CryptoValidator.assertVaultMeta(vaultMeta);
    if (vm.v !== 1) {
      throw new RangeError(`Versão de vaultMeta não suportada: ${vm.v}`);
    }
    const sp = CryptoValidator.assertScryptParams(vm.scryptParams);
    const kc = CryptoValidator._sanitizeKeyCheck(vm.keyCheck);
    const out: VaultMeta = {
      v: 1,
      salt: vm.salt,
      scryptParams: { N: sp.N, r: sp.r, p: sp.p },
      keyCheck: kc,
    };
    // VaultMeta has readonly updatedAt, so we use type assertion
    if (vm.updatedAt !== undefined) { (out as { updatedAt?: number }).updatedAt = vm.updatedAt; }
    return out;
  }

  static _sanitizeKeyCheck(kc: KeyCheckRaw): KeyCheck {
    if (kc.v !== undefined && kc.v !== 1) {
      throw new RangeError(`Versão de keyCheck não suportada: ${kc.v}`);
    }
    if (typeof kc.iv !== 'string' || !kc.iv || typeof kc.tag !== 'string' || !kc.tag || typeof kc.ct !== 'string' || !kc.ct) {
      throw new TypeError('vaultMeta.keyCheck incompleto');
    }
    return { v: 1, iv: kc.iv, tag: kc.tag, ct: kc.ct };
  }

  static validateBlockMeta(meta: unknown): BlockAadMeta {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new TypeError('Metadados do bloco são obrigatórios');
    }
    const m = meta as Record<string, unknown>;
    CryptoValidator.assertFileId(m.fileId);
    const partIndex = m.partIndex ?? 0;
    const blockIndex = m.blockIndex;
    const plainLen = m.plainLen;
    CryptoValidator.assertUint32(partIndex, 'partIndex');
    CryptoValidator.assertUint32(blockIndex, 'blockIndex');
    CryptoValidator.assertUint32(plainLen, 'plainLen');
    return {
      fileId: m.fileId as string,
      partIndex: partIndex as number,
      blockIndex: blockIndex as number,
      plainLen: plainLen as number,
    };
  }

  static validateBlockCiphertext(enc: Buffer): void {
    if (enc.length <= IV_SIZE + TAG_SIZE || enc.length > ENC_BLOCK_SIZE) {
      throw new RangeError(
        `Bloco cifrado deve ter entre ${IV_SIZE + TAG_SIZE + 1} e ${ENC_BLOCK_SIZE} bytes (recebido: ${enc.length})`
      );
    }
  }
}