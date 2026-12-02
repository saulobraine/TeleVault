'use strict';

// TeleVault Cryptographic Core (native node:crypto, zero external dependencies).
// Blocks aligned to 1 MiB (1,048,576 B) for direct compatibility with MTProto upload.GetFile.

const crypto = require('node:crypto');
const { Transform } = require('node:stream');

const ENC_BLOCK_SIZE = 1024 * 1024; // Exact 1,048,576 B per encrypted block
const IV_SIZE = 12;
const TAG_SIZE = 16;
const OVERHEAD = IV_SIZE + TAG_SIZE; // 28 B
const PLAIN_BLOCK_SIZE = ENC_BLOCK_SIZE - OVERHEAD; // 1,048,548 B max plaintext per block

const KEY_SIZE = 32; // AES-256
const SALT_SIZE = 32;
const INDEX_MAGIC = Buffer.from('TVLT1', 'ascii');
const INDEX_HEADER_MIN = INDEX_MAGIC.length + SALT_SIZE + IV_SIZE + TAG_SIZE; // 65 B
const INDEX_HKDF_INFO = Buffer.from('televault:index:v1', 'utf8');
const KEYCHECK_PLAINTEXT = Buffer.from('televault:keycheck:v1', 'utf8');
const KEYCHECK_AAD = Buffer.from('televault:keycheck', 'utf8');
const KEYEXPORT_AAD = Buffer.from('televault:keyexport:v1', 'utf8');
const VAULT_KEY_FORMAT = 'TVKEY1';
const MAX_KEY_PAYLOAD_BYTES = 1048576;

const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
});

class CryptoValidator {
  static toBuffer(input, name) {
    if (Buffer.isBuffer(input)) return input;
    if (ArrayBuffer.isView(input)) {
      return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError(`${name} deve ser um Buffer ou Uint8Array`);
  }

  static assertKey32(key, name = 'chave') {
    const buf = CryptoValidator.toBuffer(key, name);
    if (buf.length !== KEY_SIZE) {
      throw new RangeError(`${name} deve ter exatamente ${KEY_SIZE} bytes (recebido: ${buf.length})`);
    }
    return buf;
  }

  static assertUint32(value, name) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`${name} deve ser um inteiro uint32 válido`);
    }
    return value;
  }

  static assertFileId(fileId) {
    if (typeof fileId !== 'string' || fileId.length === 0) {
      throw new TypeError('fileId deve ser uma string não vazia');
    }
    return fileId;
  }

  static decodeField(val, name) {
    if (Buffer.isBuffer(val)) return val;
    if (ArrayBuffer.isView(val)) return CryptoValidator.toBuffer(val, name);
    if (typeof val === 'string' && val.length > 0) return Buffer.from(val, 'base64');
    throw new TypeError(`${name} inválido`);
  }

  static assertScryptParams(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new TypeError('scryptParams deve ser um objeto válido');
    }
    const N = params.N ?? params.cost ?? DEFAULT_SCRYPT_PARAMS.N;
    const r = params.r ?? params.blockSize ?? DEFAULT_SCRYPT_PARAMS.r;
    const p = params.p ?? params.parallelization ?? DEFAULT_SCRYPT_PARAMS.p;

    CryptoValidator._assertScryptBounds(N, r, p);
    return { N, r, p };
  }

  static _assertScryptBounds(N, r, p) {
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

  static assertVaultMeta(vaultMeta) {
    if (!vaultMeta || typeof vaultMeta !== 'object' || Array.isArray(vaultMeta)) {
      throw new TypeError('vaultMeta deve ser um objeto válido');
    }
    if (vaultMeta.v === undefined || vaultMeta.v === null) {
      throw new TypeError('vaultMeta.v é obrigatório');
    }
    if (typeof vaultMeta.salt !== 'string' || vaultMeta.salt.length === 0) {
      throw new TypeError('vaultMeta.salt é obrigatório');
    }
    if (!vaultMeta.scryptParams || typeof vaultMeta.scryptParams !== 'object') {
      throw new TypeError('vaultMeta.scryptParams é obrigatório');
    }
    if (!vaultMeta.keyCheck || typeof vaultMeta.keyCheck !== 'object') {
      throw new TypeError('vaultMeta.keyCheck é obrigatório');
    }
    return vaultMeta;
  }

  static sanitizeVaultMeta(vaultMeta) {
    const vm = CryptoValidator.assertVaultMeta(vaultMeta);
    if (vm.v !== 1) {
      throw new RangeError(`Versão de vaultMeta não suportada: ${vm.v}`);
    }
    const sp = CryptoValidator.assertScryptParams(vm.scryptParams);
    const kc = CryptoValidator._sanitizeKeyCheck(vm.keyCheck);
    const out = {
      v: 1,
      salt: vm.salt,
      scryptParams: { N: sp.N, r: sp.r, p: sp.p },
      keyCheck: kc,
    };
    if (vm.updatedAt !== undefined) out.updatedAt = vm.updatedAt;
    return out;
  }

  static _sanitizeKeyCheck(kc) {
    if (kc.v !== undefined && kc.v !== 1) {
      throw new RangeError(`Versão de keyCheck não suportada: ${kc.v}`);
    }
    if (typeof kc.iv !== 'string' || !kc.iv || typeof kc.tag !== 'string' || !kc.tag || typeof kc.ct !== 'string' || !kc.ct) {
      throw new TypeError('vaultMeta.keyCheck incompleto');
    }
    return { v: 1, iv: kc.iv, tag: kc.tag, ct: kc.ct };
  }
}

class MasterKeyManager {
  static generateSalt(length = SALT_SIZE) {
    if (!Number.isInteger(length) || length < 16) {
      throw new RangeError('Tamanho de salt deve ser inteiro >= 16');
    }
    return crypto.randomBytes(length);
  }

  static async deriveMasterKey(password, salt, params = {}) {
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

  static _runScrypt(passBuf, saltBuf, { N, r, p }, maxmem) {
    return new Promise((resolve, reject) => {
      crypto.scrypt(passBuf, saltBuf, KEY_SIZE, { N, r, p, maxmem }, (err, derived) => {
        if (err) return reject(err);
        resolve(derived);
      });
    });
  }

  static createKeyCheck(masterKey) {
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

  static verifyMasterKey(masterKey, keyCheck) {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    if (!keyCheck || typeof keyCheck !== 'object') return false;
    if (keyCheck.v !== undefined && keyCheck.v !== 1) return false;

    return MasterKeyManager._tryVerifyKeyCheck(mk, keyCheck);
  }

  static _tryVerifyKeyCheck(mk, keyCheck) {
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

class FileKeyEnvelope {
  static generateFileKey() {
    return crypto.randomBytes(KEY_SIZE);
  }

  static buildAad(fileId) {
    CryptoValidator.assertFileId(fileId);
    return Buffer.from(`televault:fk:${fileId}`, 'utf8');
  }

  static wrapFileKey(masterKey, fileKey, fileId) {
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

  static unwrapFileKey(masterKey, wrappedObj, fileId) {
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

  static _assertEnvelopeObject(wrappedObj) {
    if (!wrappedObj || typeof wrappedObj !== 'object') {
      throw new TypeError('wrappedObj deve ser um objeto válido');
    }
    if (wrappedObj.v !== undefined && wrappedObj.v !== 1) {
      throw new Error(`Versão de envelope não suportada: ${wrappedObj.v}`);
    }
  }

  static _decryptKey(mk, iv, tag, ct, aad) {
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

class BlockCipher {
  static buildBlockAad({ fileId, partIndex = 0, blockIndex, plainLen }) {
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

  static encryptBlock(fileKey, plainBuf, meta) {
    const fk = CryptoValidator.assertKey32(fileKey, 'fileKey');
    const plain = CryptoValidator.toBuffer(plainBuf, 'plainBuf');
    if (plain.length < 1 || plain.length > PLAIN_BLOCK_SIZE) {
      throw new RangeError(`Bloco em claro deve ter entre 1 e ${PLAIN_BLOCK_SIZE} bytes (recebido: ${plain.length})`);
    }
    if (!meta || typeof meta !== 'object') {
      throw new TypeError('Metadados do bloco são obrigatórios');
    }

    const aad = BlockCipher.buildBlockAad({
      fileId: meta.fileId,
      partIndex: meta.partIndex ?? 0,
      blockIndex: meta.blockIndex,
      plainLen: plain.length,
    });

    const iv = crypto.randomBytes(IV_SIZE);
    const cipher = crypto.createCipheriv('aes-256-gcm', fk, iv);
    cipher.setAAD(aad);
    const ct = cipher.update(plain);
    const final = cipher.final();
    const tag = cipher.getAuthTag();

    return Buffer.concat([iv, ct, final, tag], OVERHEAD + plain.length);
  }

  static decryptBlock(fileKey, encBuf, meta) {
    const fk = CryptoValidator.assertKey32(fileKey, 'fileKey');
    const enc = CryptoValidator.toBuffer(encBuf, 'encBuf');
    if (enc.length <= OVERHEAD || enc.length > ENC_BLOCK_SIZE) {
      throw new RangeError(`Bloco cifrado deve ter entre ${OVERHEAD + 1} e ${ENC_BLOCK_SIZE} bytes (recebido: ${enc.length})`);
    }
    if (!meta || typeof meta !== 'object') {
      throw new TypeError('Metadados do bloco são obrigatórios');
    }

    const iv = enc.subarray(0, IV_SIZE);
    const ct = enc.subarray(IV_SIZE, enc.length - TAG_SIZE);
    const tag = enc.subarray(enc.length - TAG_SIZE);

    const aad = BlockCipher.buildBlockAad({
      fileId: meta.fileId,
      partIndex: meta.partIndex ?? 0,
      blockIndex: meta.blockIndex,
      plainLen: ct.length,
    });

    const decipher = crypto.createDecipheriv('aes-256-gcm', fk, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

class ChunkBuffer {
  constructor() {
    this._chunks = [];
    this._bufferedLen = 0;
  }

  get length() {
    return this._bufferedLen;
  }

  push(buf) {
    this._chunks.push(buf);
    this._bufferedLen += buf.length;
  }

  hasFullBlock() {
    return this._bufferedLen >= PLAIN_BLOCK_SIZE;
  }

  consumeFullBlock() {
    const block = Buffer.allocUnsafe(PLAIN_BLOCK_SIZE);
    let written = 0;
    while (written < PLAIN_BLOCK_SIZE) {
      written += this._copyNextSlice(block, written);
    }
    this._bufferedLen -= PLAIN_BLOCK_SIZE;
    return block;
  }

  _copyNextSlice(target, offset) {
    const head = this._chunks[0];
    const need = PLAIN_BLOCK_SIZE - offset;
    if (head.length <= need) {
      head.copy(target, offset);
      this._chunks.shift();
      return head.length;
    }
    head.copy(target, offset, 0, need);
    this._chunks[0] = head.subarray(need);
    return need;
  }

  drainTail() {
    if (this._bufferedLen === 0) {
      this._chunks.length = 0;
      return null;
    }
    const tail = this._chunks.length === 1
      ? this._chunks[0]
      : Buffer.concat(this._chunks, this._bufferedLen);
    this._chunks.length = 0;
    this._bufferedLen = 0;
    return tail;
  }
}

class BlockChunkEncryptor {
  constructor({ fileKey, fileId, partIndex = 0 }) {
    this.fileKey = CryptoValidator.assertKey32(fileKey, 'fileKey');
    this.fileId = CryptoValidator.assertFileId(fileId);
    this.partIndex = CryptoValidator.assertUint32(partIndex, 'partIndex');
    this.blockIndex = 0;
    this.plainSize = 0;
    this.encSize = 0;
    this._buffer = new ChunkBuffer();
    this._flushed = false;
  }

  get blockCount() {
    return this.blockIndex;
  }

  _encryptNext(plainBlock) {
    const encBlock = BlockCipher.encryptBlock(this.fileKey, plainBlock, {
      fileId: this.fileId,
      partIndex: this.partIndex,
      blockIndex: this.blockIndex,
    });
    this.blockIndex += 1;
    this.encSize += encBlock.length;
    return encBlock;
  }

  push(chunk) {
    if (this._flushed) {
      throw new Error('ChunkEncryptor já foi finalizado com flush()');
    }
    const buf = CryptoValidator.toBuffer(chunk, 'chunk');
    if (buf.length === 0) return [];

    this._buffer.push(buf);
    this.plainSize += buf.length;

    const out = [];
    while (this._buffer.hasFullBlock()) {
      out.push(this._encryptNext(this._buffer.consumeFullBlock()));
    }
    return out;
  }

  flush() {
    if (this._flushed) return [];
    this._flushed = true;

    const tail = this._buffer.drainTail();
    if (!tail) return [];

    return [this._encryptNext(tail)];
  }

  stats() {
    return {
      fileId: this.fileId,
      partIndex: this.partIndex,
      blockCount: this.blockIndex,
      plainSize: this.plainSize,
      encSize: this.encSize,
    };
  }

  static createEncryptStream({ fileKey, fileId, partIndex = 0 }) {
    const encryptor = new BlockChunkEncryptor({ fileKey, fileId, partIndex });
    const stream = new Transform({
      transform(chunk, _encoding, callback) {
        BlockChunkEncryptor._pushToStream(this, () => encryptor.push(chunk), callback);
      },
      flush(callback) {
        BlockChunkEncryptor._pushToStream(this, () => encryptor.flush(), callback);
      },
    });

    stream.encryptor = encryptor;
    Object.defineProperties(stream, {
      plainSize: { get: () => encryptor.plainSize },
      encSize: { get: () => encryptor.encSize },
      blockCount: { get: () => encryptor.blockIndex },
    });
    return stream;
  }

  static _pushToStream(stream, produceBlocks, callback) {
    try {
      const blocks = produceBlocks();
      for (const block of blocks) stream.push(block);
      callback();
    } catch (err) {
      callback(err);
    }
  }
}

class BlockRangeMapper {
  static encryptedSizeForPlain(plainSize) {
    if (!Number.isSafeInteger(plainSize) || plainSize < 0) {
      throw new RangeError('plainSize deve ser inteiro >= 0');
    }
    if (plainSize === 0) return 0;

    const fullBlocks = Math.floor(plainSize / PLAIN_BLOCK_SIZE);
    const rem = plainSize % PLAIN_BLOCK_SIZE;
    return fullBlocks * ENC_BLOCK_SIZE + (rem > 0 ? rem + OVERHEAD : 0);
  }

  static plainToEncryptedOffset(plainOffset) {
    if (!Number.isSafeInteger(plainOffset) || plainOffset < 0) {
      throw new RangeError('plainOffset deve ser inteiro >= 0');
    }
    const blockIndex = Math.floor(plainOffset / PLAIN_BLOCK_SIZE);
    const offsetInBlock = plainOffset % PLAIN_BLOCK_SIZE;
    return blockIndex * ENC_BLOCK_SIZE + IV_SIZE + offsetInBlock;
  }

  static mapPlainRange(start, end, totalPlainSize) {
    BlockRangeMapper._assertRangeBounds(start, end);
    const effectiveEnd = BlockRangeMapper._resolveEffectiveEnd(start, end, totalPlainSize);
    if (effectiveEnd === null || effectiveEnd < start) {
      return { firstBlock: 0, lastBlock: -1, blocks: [] };
    }

    const firstBlock = Math.floor(start / PLAIN_BLOCK_SIZE);
    const lastBlock = Math.floor(effectiveEnd / PLAIN_BLOCK_SIZE);
    const blocks = BlockRangeMapper._buildBlockDescriptors({
      firstBlock,
      lastBlock,
      start,
      effectiveEnd,
      totalPlainSize,
    });

    return { firstBlock, lastBlock, blocks };
  }

  static _assertRangeBounds(start, end) {
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new RangeError('start deve ser inteiro >= 0');
    }
    if (!Number.isSafeInteger(end) || end < 0) {
      throw new RangeError('end deve ser inteiro >= 0');
    }
  }

  static _resolveEffectiveEnd(start, end, totalPlainSize) {
    if (totalPlainSize === undefined) return end;

    if (!Number.isSafeInteger(totalPlainSize) || totalPlainSize < 0) {
      throw new RangeError('totalPlainSize deve ser inteiro >= 0');
    }
    if (totalPlainSize === 0 || start >= totalPlainSize) return null;

    return Math.min(end, totalPlainSize - 1);
  }

  static _buildBlockDescriptors(ctx) {
    const totalBlocks = ctx.totalPlainSize !== undefined ? Math.ceil(ctx.totalPlainSize / PLAIN_BLOCK_SIZE) : null;
    const lastBlockRem = ctx.totalPlainSize !== undefined ? ctx.totalPlainSize % PLAIN_BLOCK_SIZE : 0;
    const blocks = [];

    for (let b = ctx.firstBlock; b <= ctx.lastBlock; b++) {
      blocks.push(BlockRangeMapper._createDescriptor(b, ctx, totalBlocks, lastBlockRem));
    }
    return blocks;
  }

  static _createDescriptor(blockIndex, ctx, totalBlocks, lastBlockRem) {
    const blockPlainStart = blockIndex * PLAIN_BLOCK_SIZE;
    const sliceStart = blockIndex === ctx.firstBlock ? ctx.start - blockPlainStart : 0;
    const sliceEnd = blockIndex === ctx.lastBlock ? (ctx.effectiveEnd - blockPlainStart) + 1 : PLAIN_BLOCK_SIZE;
    const isPartialTail = totalBlocks !== null && blockIndex === totalBlocks - 1 && lastBlockRem > 0;

    return {
      blockIndex,
      encOffset: blockIndex * ENC_BLOCK_SIZE,
      encLength: isPartialTail ? lastBlockRem + OVERHEAD : ENC_BLOCK_SIZE,
      sliceStart,
      sliceEnd,
    };
  }
}

class IndexPayloadCipher {
  static deriveIndexKey(masterKey, salt) {
    const raw = crypto.hkdfSync('sha256', masterKey, salt, INDEX_HKDF_INFO, KEY_SIZE);
    return Buffer.from(raw);
  }

  static isEncryptedIndexPayload(buf) {
    if (!Buffer.isBuffer(buf) && !ArrayBuffer.isView(buf)) return false;

    const b = CryptoValidator.toBuffer(buf, 'buf');
    return b.length >= INDEX_HEADER_MIN && b.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC);
  }

  static encryptIndexPayload(masterKey, jsonObj) {
    const mk = CryptoValidator.assertKey32(masterKey, 'masterKey');
    const jsonText = JSON.stringify(jsonObj);
    if (typeof jsonText !== 'string') {
      throw new TypeError('jsonObj não é serializável em JSON');
    }

    const plain = Buffer.from(jsonText, 'utf8');
    const salt = crypto.randomBytes(SALT_SIZE);
    const iv = crypto.randomBytes(IV_SIZE);
    const aad = Buffer.concat([INDEX_MAGIC, salt]);
    const indexKey = IndexPayloadCipher.deriveIndexKey(mk, salt);

    return IndexPayloadCipher._sealIndex(indexKey, salt, iv, aad, plain);
  }

  static _sealIndex(indexKey, salt, iv, aad, plain) {
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', indexKey, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([INDEX_MAGIC, salt, iv, ct, tag]);
    } finally {
      indexKey.fill(0);
    }
  }

  static decryptIndexPayload(masterKey, buf) {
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

  static _sliceIndexBuffer(data) {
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

  static _openIndex(indexKey, { iv, ct, tag, aad }) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', indexKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    } finally {
      indexKey.fill(0);
    }
  }
}

class VaultKeyExporter {
  static async exportVaultKeyPayload(masterKey, vaultMeta, exportPassword) {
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

  static async _exportEncrypted(mk, sanitizedVault, exportPassword, createdAt) {
    const salt = MasterKeyManager.generateSalt(SALT_SIZE);
    const scryptParams = { ...DEFAULT_SCRYPT_PARAMS };
    const transportKey = await MasterKeyManager.deriveMasterKey(exportPassword, salt, scryptParams);

    try {
      return VaultKeyExporter._sealExportPayload(mk, sanitizedVault, transportKey, salt, scryptParams, createdAt);
    } finally {
      transportKey.fill(0);
    }
  }

  static _sealExportPayload(mk, sanitizedVault, transportKey, salt, scryptParams, createdAt) {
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

  static async importVaultKeyPayload(rawInput, exportPassword) {
    const jsonStr = VaultKeyExporter._readRawPayload(rawInput);
    const obj = VaultKeyExporter._parseOuterPayload(jsonStr);

    let masterKey = null;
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

  static _readRawPayload(rawInput) {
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

  static _parseOuterPayload(jsonStr) {
    let obj;
    try {
      obj = JSON.parse(jsonStr);
    } catch {
      throw new Error('Arquivo de chave inválido (JSON malformado).');
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.format !== VAULT_KEY_FORMAT) {
      throw new Error('Formato de arquivo de chave inválido (esperado TVKEY1).');
    }
    if (typeof obj.encrypted !== 'boolean') {
      throw new Error('Arquivo de chave inválido (campo encrypted ausente ou inválido).');
    }
    return obj;
  }

  static async _extractEncryptedPayload(obj, exportPassword) {
    if (typeof exportPassword !== 'string' || exportPassword.length === 0) {
      throw Object.assign(new Error('Este arquivo de chave está protegido por senha.'), {
        code: 'EXPORT_PASSWORD_REQUIRED',
      });
    }
    if (!obj.kdf || typeof obj.kdf !== 'object' || !obj.cipher || typeof obj.cipher !== 'object') {
      throw new Error('Arquivo de chave cifrado incompleto (kdf/cipher ausentes).');
    }

    const salt = CryptoValidator.decodeField(obj.kdf.salt, 'kdf.salt');
    const scryptParams = CryptoValidator.assertScryptParams(obj.kdf.scryptParams ?? DEFAULT_SCRYPT_PARAMS);
    const iv = CryptoValidator.decodeField(obj.cipher.iv, 'cipher.iv');
    const tag = CryptoValidator.decodeField(obj.cipher.tag, 'cipher.tag');
    const ct = CryptoValidator.decodeField(obj.cipher.ct, 'cipher.ct');
    if (iv.length !== IV_SIZE || tag.length !== TAG_SIZE) {
      throw new Error('Parâmetros criptográficos inválidos no arquivo de chave.');
    }

    const transportKey = await MasterKeyManager.deriveMasterKey(exportPassword, salt, scryptParams);
    const plainBuf = VaultKeyExporter._decryptTransportPayload(transportKey, iv, tag, ct);
    return VaultKeyExporter._parseInnerPayload(plainBuf);
  }

  static _decryptTransportPayload(transportKey, iv, tag, ct) {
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

  static _parseInnerPayload(plainBuf) {
    let inner;
    try {
      inner = JSON.parse(plainBuf.toString('utf8'));
    } catch {
      throw new Error('Payload interno do arquivo de chave inválido.');
    } finally {
      plainBuf.fill(0);
    }

    if (!inner || typeof inner !== 'object' || Array.isArray(inner) || typeof inner.masterKey !== 'string' || inner.masterKey.length === 0) {
      throw new Error('Payload interno do arquivo de chave incompleto.');
    }
    return {
      masterKey: Buffer.from(inner.masterKey, 'base64'),
      vault: inner.vault ? CryptoValidator.sanitizeVaultMeta(inner.vault) : null,
    };
  }

  static _extractPlainPayload(obj) {
    if (typeof obj.masterKey !== 'string' || obj.masterKey.length === 0) {
      throw new Error('Arquivo de chave inválido (masterKey ausente).');
    }
    return {
      masterKey: Buffer.from(obj.masterKey, 'base64'),
      vault: obj.vault ? CryptoValidator.sanitizeVaultMeta(obj.vault) : null,
    };
  }

  static _verifyImportedKey(masterKey, vault) {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_SIZE) {
      throw new Error(`masterKey inválida no arquivo de chave (esperado ${KEY_SIZE} bytes).`);
    }
    if (vault && vault.keyCheck && !MasterKeyManager.verifyMasterKey(masterKey, vault.keyCheck)) {
      throw new Error('A chave importada não corresponde ao verificador (keyCheck) do cofre.');
    }
  }
}

class VaultCrypto {
  static get ENC_BLOCK_SIZE() { return ENC_BLOCK_SIZE; }
  static get IV_SIZE() { return IV_SIZE; }
  static get TAG_SIZE() { return TAG_SIZE; }
  static get OVERHEAD() { return OVERHEAD; }
  static get PLAIN_BLOCK_SIZE() { return PLAIN_BLOCK_SIZE; }
  static get KEY_SIZE() { return KEY_SIZE; }
  static get SALT_SIZE() { return SALT_SIZE; }
  static get INDEX_MAGIC() { return INDEX_MAGIC; }
  static get DEFAULT_SCRYPT_PARAMS() { return DEFAULT_SCRYPT_PARAMS; }

  static assertScryptParams(params) { return CryptoValidator.assertScryptParams(params); }
  static sanitizeVaultMeta(vaultMeta) { return CryptoValidator.sanitizeVaultMeta(vaultMeta); }
  static generateSalt(length) { return MasterKeyManager.generateSalt(length); }
  static deriveMasterKey(password, salt, params) { return MasterKeyManager.deriveMasterKey(password, salt, params); }
  static createKeyCheck(masterKey) { return MasterKeyManager.createKeyCheck(masterKey); }
  static verifyMasterKey(masterKey, keyCheck) { return MasterKeyManager.verifyMasterKey(masterKey, keyCheck); }
  static generateFileKey() { return FileKeyEnvelope.generateFileKey(); }
  static wrapFileKey(masterKey, fileKey, fileId) { return FileKeyEnvelope.wrapFileKey(masterKey, fileKey, fileId); }
  static unwrapFileKey(masterKey, wrappedObj, fileId) { return FileKeyEnvelope.unwrapFileKey(masterKey, wrappedObj, fileId); }
  static buildBlockAad(meta) { return BlockCipher.buildBlockAad(meta); }
  static encryptBlock(fileKey, plainBuf, meta) { return BlockCipher.encryptBlock(fileKey, plainBuf, meta); }
  static decryptBlock(fileKey, encBuf, meta) { return BlockCipher.decryptBlock(fileKey, encBuf, meta); }
  static createBlockEncryptStream(opts) { return BlockChunkEncryptor.createEncryptStream(opts); }
  static encryptedSizeForPlain(plainSize) { return BlockRangeMapper.encryptedSizeForPlain(plainSize); }
  static plainToEncryptedOffset(plainOffset) { return BlockRangeMapper.plainToEncryptedOffset(plainOffset); }
  static mapPlainRange(start, end, totalPlainSize) { return BlockRangeMapper.mapPlainRange(start, end, totalPlainSize); }
  static isEncryptedIndexPayload(buf) { return IndexPayloadCipher.isEncryptedIndexPayload(buf); }
  static encryptIndexPayload(masterKey, jsonObj) { return IndexPayloadCipher.encryptIndexPayload(masterKey, jsonObj); }
  static decryptIndexPayload(masterKey, buf) { return IndexPayloadCipher.decryptIndexPayload(masterKey, buf); }
  static exportVaultKeyPayload(masterKey, vaultMeta, exportPassword) { return VaultKeyExporter.exportVaultKeyPayload(masterKey, vaultMeta, exportPassword); }
  static importVaultKeyPayload(rawInput, exportPassword) { return VaultKeyExporter.importVaultKeyPayload(rawInput, exportPassword); }
}

module.exports = {
  // Constants
  ENC_BLOCK_SIZE,
  IV_SIZE,
  TAG_SIZE,
  OVERHEAD,
  PLAIN_BLOCK_SIZE,
  KEY_SIZE,
  SALT_SIZE,
  INDEX_MAGIC,
  DEFAULT_SCRYPT_PARAMS,
  // Semantic English classes
  VaultCrypto,
  CryptoValidator,
  MasterKeyManager,
  FileKeyEnvelope,
  BlockCipher,
  ChunkBuffer,
  BlockChunkEncryptor,
  BlockRangeMapper,
  IndexPayloadCipher,
  VaultKeyExporter,
  // Semantic English functions & compatibility aliases
  assertScryptParams: CryptoValidator.assertScryptParams,
  sanitizeVaultMeta: CryptoValidator.sanitizeVaultMeta,
  generateSalt: MasterKeyManager.generateSalt,
  deriveMasterKey: MasterKeyManager.deriveMasterKey,
  createKeyCheck: MasterKeyManager.createKeyCheck,
  verifyMasterKey: MasterKeyManager.verifyMasterKey,
  generateFileKey: FileKeyEnvelope.generateFileKey,
  wrapFileKey: FileKeyEnvelope.wrapFileKey,
  unwrapFileKey: FileKeyEnvelope.unwrapFileKey,
  buildBlockAad: BlockCipher.buildBlockAad,
  encryptBlock: BlockCipher.encryptBlock,
  decryptBlock: BlockCipher.decryptBlock,
  ChunkEncryptor: BlockChunkEncryptor,
  createBlockEncryptStream: BlockChunkEncryptor.createEncryptStream,
  encryptedSizeForPlain: BlockRangeMapper.encryptedSizeForPlain,
  plainToEncryptedOffset: BlockRangeMapper.plainToEncryptedOffset,
  mapPlainRange: BlockRangeMapper.mapPlainRange,
  isEncryptedIndexPayload: IndexPayloadCipher.isEncryptedIndexPayload,
  encryptIndexPayload: IndexPayloadCipher.encryptIndexPayload,
  decryptIndexPayload: IndexPayloadCipher.decryptIndexPayload,
  exportVaultKeyPayload: VaultKeyExporter.exportVaultKeyPayload,
  importVaultKeyPayload: VaultKeyExporter.importVaultKeyPayload,
};
