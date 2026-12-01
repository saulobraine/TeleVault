'use strict';

// Núcleo criptográfico do TeleVault (node:crypto nativo, zero dependências externas).
// Blocos alinhados a 1 MiB (1.048.576 B) para compatibilidade direta com upload.GetFile do MTProto.

const crypto = require('node:crypto');
const { Transform } = require('node:stream');

const ENC_BLOCK_SIZE = 1024 * 1024; // 1.048.576 B exatos por bloco cifrado
const IV_SIZE = 12;
const TAG_SIZE = 16;
const OVERHEAD = IV_SIZE + TAG_SIZE; // 28 B
const PLAIN_BLOCK_SIZE = ENC_BLOCK_SIZE - OVERHEAD; // 1.048.548 B máximo de plaintext por bloco

const KEY_SIZE = 32; // AES-256
const SALT_SIZE = 32;
const INDEX_MAGIC = Buffer.from('TVLT1', 'ascii');
const INDEX_HEADER_MIN = INDEX_MAGIC.length + SALT_SIZE + IV_SIZE + TAG_SIZE; // 65 B
const INDEX_HKDF_INFO = Buffer.from('televault:index:v1', 'utf8');
const KEYCHECK_PLAINTEXT = Buffer.from('televault:keycheck:v1', 'utf8');
const KEYCHECK_AAD = Buffer.from('televault:keycheck', 'utf8');
const KEYEXPORT_AAD = Buffer.from('televault:keyexport:v1', 'utf8');
const VAULT_KEY_FORMAT = 'TVKEY1';

const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
});

function toBuf(input, name) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${name} deve ser um Buffer ou Uint8Array`);
}

function assertKey32(key, name = 'chave') {
  const buf = toBuf(key, name);
  if (buf.length !== KEY_SIZE) {
    throw new RangeError(`${name} deve ter exatamente ${KEY_SIZE} bytes (recebido: ${buf.length})`);
  }
  return buf;
}

function assertUint32(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${name} deve ser um inteiro uint32 válido`);
  }
  return value;
}

function assertFileId(fileId) {
  if (typeof fileId !== 'string' || fileId.length === 0) {
    throw new TypeError('fileId deve ser uma string não vazia');
  }
  return fileId;
}

function decodeField(val, name) {
  if (Buffer.isBuffer(val)) return val;
  if (ArrayBuffer.isView(val)) return toBuf(val, name);
  if (typeof val === 'string' && val.length > 0) return Buffer.from(val, 'base64');
  throw new TypeError(`${name} inválido`);
}

// ---------- KDF e verificação da chave mestra ----------

function generateSalt(length = SALT_SIZE) {
  if (!Number.isInteger(length) || length < 16) {
    throw new RangeError('Tamanho de salt deve ser inteiro >= 16');
  }
  return crypto.randomBytes(length);
}

function assertScryptParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('scryptParams deve ser um objeto válido');
  }
  const N = params.N ?? params.cost ?? DEFAULT_SCRYPT_PARAMS.N;
  const r = params.r ?? params.blockSize ?? DEFAULT_SCRYPT_PARAMS.r;
  const p = params.p ?? params.parallelization ?? DEFAULT_SCRYPT_PARAMS.p;

  if (!Number.isInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0) {
    throw new RangeError('scrypt N deve ser potência de 2 entre 1024 e 131072');
  }
  if (!Number.isInteger(r) || r < 1 || r > 16) {
    throw new RangeError('scrypt r deve ser inteiro entre 1 e 16');
  }
  if (!Number.isInteger(p) || p < 1 || p > 4) {
    throw new RangeError('scrypt p deve ser inteiro entre 1 e 4');
  }
  return { N, r, p };
}

function deriveMasterKey(password, salt, params = {}) {
  let passBuf;
  if (typeof password === 'string') {
    passBuf = Buffer.from(password, 'utf8');
  } else {
    passBuf = toBuf(password, 'password');
  }
  if (passBuf.length === 0) {
    return Promise.reject(new Error('Senha mestra não pode ser vazia'));
  }

  let saltBuf;
  try {
    saltBuf = toBuf(salt, 'salt');
  } catch (err) {
    return Promise.reject(err);
  }
  if (saltBuf.length < 16) {
    return Promise.reject(new RangeError('salt deve ter pelo menos 16 bytes'));
  }

  let validated;
  try {
    validated = assertScryptParams(params);
  } catch (err) {
    return Promise.reject(err);
  }
  const { N, r, p } = validated;
  const minMem = 128 * N * r * 2;
  const maxmem = Math.max(params.maxmem ?? 0, minMem, 64 * 1024 * 1024);

  return new Promise((resolve, reject) => {
    crypto.scrypt(passBuf, saltBuf, KEY_SIZE, { N, r, p, maxmem }, (err, derived) => {
      if (err) return reject(err);
      resolve(derived);
    });
  });
}

function createKeyCheck(masterKey) {
  const mk = assertKey32(masterKey, 'masterKey');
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

function verifyMasterKey(masterKey, keyCheck) {
  const mk = assertKey32(masterKey, 'masterKey');
  if (!keyCheck || typeof keyCheck !== 'object') return false;
  if (keyCheck.v !== undefined && keyCheck.v !== 1) return false;
  try {
    const iv = decodeField(keyCheck.iv, 'iv');
    const tag = decodeField(keyCheck.tag, 'tag');
    const ct = decodeField(keyCheck.ct, 'ct');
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

// ---------- Envelope de chave por arquivo ----------

function generateFileKey() {
  return crypto.randomBytes(KEY_SIZE);
}

function fileKeyAad(fileId) {
  assertFileId(fileId);
  return Buffer.from(`televault:fk:${fileId}`, 'utf8');
}

function wrapFileKey(masterKey, fileKey, fileId) {
  const mk = assertKey32(masterKey, 'masterKey');
  const fk = assertKey32(fileKey, 'fileKey');
  const aad = fileKeyAad(fileId);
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

function unwrapFileKey(masterKey, wrappedObj, fileId) {
  const mk = assertKey32(masterKey, 'masterKey');
  const aad = fileKeyAad(fileId);
  if (!wrappedObj || typeof wrappedObj !== 'object') {
    throw new TypeError('wrappedObj deve ser um objeto válido');
  }
  if (wrappedObj.v !== undefined && wrappedObj.v !== 1) {
    throw new Error(`Versão de envelope não suportada: ${wrappedObj.v}`);
  }

  const iv = decodeField(wrappedObj.iv, 'iv');
  const tag = decodeField(wrappedObj.tag, 'tag');
  const ct = decodeField(wrappedObj.ct, 'ct');
  if (iv.length !== IV_SIZE) throw new RangeError(`IV deve ter ${IV_SIZE} bytes`);
  if (tag.length !== TAG_SIZE) throw new RangeError(`Tag deve ter ${TAG_SIZE} bytes`);

  const decipher = crypto.createDecipheriv('aes-256-gcm', mk, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const fk = Buffer.concat([decipher.update(ct), decipher.final()]);
  if (fk.length !== KEY_SIZE) {
    throw new Error('Tamanho inválido de fileKey decifrada');
  }
  return fk;
}

// ---------- Cifragem e decifragem por bloco alinhado ----------

function buildBlockAad({ fileId, partIndex = 0, blockIndex, plainLen }) {
  assertFileId(fileId);
  const pIdx = assertUint32(partIndex, 'partIndex');
  const bIdx = assertUint32(blockIndex, 'blockIndex');
  const pLen = assertUint32(plainLen, 'plainLen');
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

function encryptBlock(fileKey, plainBuf, meta) {
  const fk = assertKey32(fileKey, 'fileKey');
  const plain = toBuf(plainBuf, 'plainBuf');
  if (plain.length < 1 || plain.length > PLAIN_BLOCK_SIZE) {
    throw new RangeError(`Bloco em claro deve ter entre 1 e ${PLAIN_BLOCK_SIZE} bytes (recebido: ${plain.length})`);
  }
  if (!meta || typeof meta !== 'object') {
    throw new TypeError('Metadados do bloco são obrigatórios');
  }

  const aad = buildBlockAad({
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

function decryptBlock(fileKey, encBuf, meta) {
  const fk = assertKey32(fileKey, 'fileKey');
  const enc = toBuf(encBuf, 'encBuf');
  if (enc.length <= OVERHEAD || enc.length > ENC_BLOCK_SIZE) {
    throw new RangeError(`Bloco cifrado deve ter entre ${OVERHEAD + 1} e ${ENC_BLOCK_SIZE} bytes (recebido: ${enc.length})`);
  }
  if (!meta || typeof meta !== 'object') {
    throw new TypeError('Metadados do bloco são obrigatórios');
  }

  const iv = enc.subarray(0, IV_SIZE);
  const ct = enc.subarray(IV_SIZE, enc.length - TAG_SIZE);
  const tag = enc.subarray(enc.length - TAG_SIZE);
  const plainLen = ct.length;

  const aad = buildBlockAad({
    fileId: meta.fileId,
    partIndex: meta.partIndex ?? 0,
    blockIndex: meta.blockIndex,
    plainLen,
  });

  const decipher = crypto.createDecipheriv('aes-256-gcm', fk, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// ---------- Streaming de cifragem para envio multiparte ----------

class ChunkEncryptor {
  constructor({ fileKey, fileId, partIndex = 0 }) {
    this.fileKey = assertKey32(fileKey, 'fileKey');
    this.fileId = assertFileId(fileId);
    this.partIndex = assertUint32(partIndex, 'partIndex');
    this.blockIndex = 0;
    this.plainSize = 0;
    this.encSize = 0;
    this._chunks = [];
    this._bufferedLen = 0;
    this._flushed = false;
  }

  get blockCount() {
    return this.blockIndex;
  }

  _consumePlainBlock() {
    const block = Buffer.allocUnsafe(PLAIN_BLOCK_SIZE);
    let written = 0;
    while (written < PLAIN_BLOCK_SIZE) {
      const head = this._chunks[0];
      const need = PLAIN_BLOCK_SIZE - written;
      if (head.length <= need) {
        head.copy(block, written);
        written += head.length;
        this._chunks.shift();
      } else {
        head.copy(block, written, 0, need);
        this._chunks[0] = head.subarray(need);
        written += need;
      }
    }
    this._bufferedLen -= PLAIN_BLOCK_SIZE;
    return block;
  }

  push(chunk) {
    if (this._flushed) {
      throw new Error('ChunkEncryptor já foi finalizado com flush()');
    }
    const buf = toBuf(chunk, 'chunk');
    if (buf.length === 0) return [];

    this._chunks.push(buf);
    this._bufferedLen += buf.length;
    this.plainSize += buf.length;

    const out = [];
    while (this._bufferedLen >= PLAIN_BLOCK_SIZE) {
      const plainBlock = this._consumePlainBlock();
      const encBlock = encryptBlock(this.fileKey, plainBlock, {
        fileId: this.fileId,
        partIndex: this.partIndex,
        blockIndex: this.blockIndex,
      });
      this.blockIndex += 1;
      this.encSize += encBlock.length;
      out.push(encBlock);
    }
    return out;
  }

  flush() {
    if (this._flushed) return [];
    this._flushed = true;
    if (this._bufferedLen === 0) {
      this._chunks.length = 0;
      return [];
    }

    const tail = this._chunks.length === 1
      ? this._chunks[0]
      : Buffer.concat(this._chunks, this._bufferedLen);
    this._chunks.length = 0;
    this._bufferedLen = 0;

    const encBlock = encryptBlock(this.fileKey, tail, {
      fileId: this.fileId,
      partIndex: this.partIndex,
      blockIndex: this.blockIndex,
    });
    this.blockIndex += 1;
    this.encSize += encBlock.length;
    return [encBlock];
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
}

function createBlockEncryptStream({ fileKey, fileId, partIndex = 0 }) {
  const encryptor = new ChunkEncryptor({ fileKey, fileId, partIndex });
  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const blocks = encryptor.push(chunk);
        for (let i = 0; i < blocks.length; i++) {
          this.push(blocks[i]);
        }
        callback();
      } catch (err) {
        callback(err);
      }
    },
    flush(callback) {
      try {
        const blocks = encryptor.flush();
        for (let i = 0; i < blocks.length; i++) {
          this.push(blocks[i]);
        }
        callback();
      } catch (err) {
        callback(err);
      }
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

// ---------- Mapeamento de Range e cálculo de offsets/tamanhos ----------

function encryptedSizeForPlain(plainSize) {
  if (!Number.isSafeInteger(plainSize) || plainSize < 0) {
    throw new RangeError('plainSize deve ser inteiro >= 0');
  }
  if (plainSize === 0) return 0;
  const fullBlocks = Math.floor(plainSize / PLAIN_BLOCK_SIZE);
  const rem = plainSize % PLAIN_BLOCK_SIZE;
  return fullBlocks * ENC_BLOCK_SIZE + (rem > 0 ? rem + OVERHEAD : 0);
}

function plainToEncryptedOffset(plainOffset) {
  if (!Number.isSafeInteger(plainOffset) || plainOffset < 0) {
    throw new RangeError('plainOffset deve ser inteiro >= 0');
  }
  const blockIndex = Math.floor(plainOffset / PLAIN_BLOCK_SIZE);
  const offsetInBlock = plainOffset % PLAIN_BLOCK_SIZE;
  return blockIndex * ENC_BLOCK_SIZE + IV_SIZE + offsetInBlock;
}

function mapPlainRange(start, end, totalPlainSize) {
  if (!Number.isSafeInteger(start) || start < 0) {
    throw new RangeError('start deve ser inteiro >= 0');
  }
  if (!Number.isSafeInteger(end) || end < 0) {
    throw new RangeError('end deve ser inteiro >= 0');
  }

  let effectiveEnd = end;
  if (totalPlainSize !== undefined) {
    if (!Number.isSafeInteger(totalPlainSize) || totalPlainSize < 0) {
      throw new RangeError('totalPlainSize deve ser inteiro >= 0');
    }
    if (totalPlainSize === 0 || start >= totalPlainSize) {
      return { firstBlock: 0, lastBlock: -1, blocks: [] };
    }
    effectiveEnd = Math.min(end, totalPlainSize - 1);
  }

  if (effectiveEnd < start) {
    return { firstBlock: 0, lastBlock: -1, blocks: [] };
  }

  const firstBlock = Math.floor(start / PLAIN_BLOCK_SIZE);
  const lastBlock = Math.floor(effectiveEnd / PLAIN_BLOCK_SIZE);
  const totalBlocks = totalPlainSize !== undefined ? Math.ceil(totalPlainSize / PLAIN_BLOCK_SIZE) : null;
  const lastBlockRem = totalPlainSize !== undefined ? totalPlainSize % PLAIN_BLOCK_SIZE : 0;

  const blocks = [];
  for (let b = firstBlock; b <= lastBlock; b++) {
    const blockPlainStart = b * PLAIN_BLOCK_SIZE;
    const sliceStart = b === firstBlock ? start - blockPlainStart : 0;
    const sliceEnd = b === lastBlock ? (effectiveEnd - blockPlainStart) + 1 : PLAIN_BLOCK_SIZE;

    let encLength = ENC_BLOCK_SIZE;
    if (totalBlocks !== null && b === totalBlocks - 1 && lastBlockRem > 0) {
      encLength = lastBlockRem + OVERHEAD;
    }

    blocks.push({
      blockIndex: b,
      encOffset: b * ENC_BLOCK_SIZE,
      encLength,
      sliceStart,
      sliceEnd,
    });
  }

  return { firstBlock, lastBlock, blocks };
}

// ---------- Cifragem do índice remoto (formato TVLT1) ----------

function deriveIndexKey(masterKey, salt) {
  const raw = crypto.hkdfSync('sha256', masterKey, salt, INDEX_HKDF_INFO, KEY_SIZE);
  return Buffer.from(raw);
}

function isEncryptedIndexPayload(buf) {
  if (!Buffer.isBuffer(buf) && !ArrayBuffer.isView(buf)) return false;
  const b = toBuf(buf, 'buf');
  return b.length >= INDEX_HEADER_MIN && b.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC);
}

function encryptIndexPayload(masterKey, jsonObj) {
  const mk = assertKey32(masterKey, 'masterKey');
  const jsonText = JSON.stringify(jsonObj);
  if (typeof jsonText !== 'string') {
    throw new TypeError('jsonObj não é serializável em JSON');
  }
  const plain = Buffer.from(jsonText, 'utf8');
  const salt = crypto.randomBytes(SALT_SIZE);
  const iv = crypto.randomBytes(IV_SIZE);
  const aad = Buffer.concat([INDEX_MAGIC, salt]);
  const indexKey = deriveIndexKey(mk, salt);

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

function decryptIndexPayload(masterKey, buf) {
  const mk = assertKey32(masterKey, 'masterKey');
  const data = toBuf(buf, 'buf');
  if (data.length < INDEX_HEADER_MIN) {
    throw new Error('Payload de índice truncado');
  }
  if (!data.subarray(0, INDEX_MAGIC.length).equals(INDEX_MAGIC)) {
    throw new Error('Cabeçalho de índice inválido (esperado TVLT1)');
  }

  let off = INDEX_MAGIC.length;
  const salt = data.subarray(off, off + SALT_SIZE); off += SALT_SIZE;
  const iv = data.subarray(off, off + IV_SIZE); off += IV_SIZE;
  const ct = data.subarray(off, data.length - TAG_SIZE);
  const tag = data.subarray(data.length - TAG_SIZE);
  const aad = Buffer.concat([INDEX_MAGIC, salt]);
  const indexKey = deriveIndexKey(mk, salt);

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

// ---------- Exportação e importação de chave do cofre (formato TVKEY1) ----------

function assertVaultMeta(vaultMeta) {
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

function sanitizeVaultMeta(vaultMeta) {
  const vm = assertVaultMeta(vaultMeta);
  if (vm.v !== 1) {
    throw new RangeError(`Versão de vaultMeta não suportada: ${vm.v}`);
  }
  const sp = assertScryptParams(vm.scryptParams);
  const kc = vm.keyCheck;
  if (kc.v !== undefined && kc.v !== 1) {
    throw new RangeError(`Versão de keyCheck não suportada: ${kc.v}`);
  }
  if (typeof kc.iv !== 'string' || !kc.iv || typeof kc.tag !== 'string' || !kc.tag || typeof kc.ct !== 'string' || !kc.ct) {
    throw new TypeError('vaultMeta.keyCheck incompleto');
  }
  const out = {
    v: 1,
    salt: vm.salt,
    scryptParams: { N: sp.N, r: sp.r, p: sp.p },
    keyCheck: {
      v: 1,
      iv: kc.iv,
      tag: kc.tag,
      ct: kc.ct,
    },
  };
  if (vm.updatedAt !== undefined) {
    out.updatedAt = vm.updatedAt;
  }
  return out;
}

async function exportVaultKeyPayload(masterKey, vaultMeta, exportPassword) {
  const mk = assertKey32(masterKey, 'masterKey');
  const sanitizedVault = sanitizeVaultMeta(vaultMeta);
  if (exportPassword !== undefined && exportPassword !== null && typeof exportPassword !== 'string') {
    throw new TypeError('exportPassword deve ser uma string');
  }

  const createdAt = new Date().toISOString();
  if (typeof exportPassword === 'string' && exportPassword.length > 0) {
    const salt = generateSalt(SALT_SIZE);
    const scryptParams = { ...DEFAULT_SCRYPT_PARAMS };
    const transportKey = await deriveMasterKey(exportPassword, salt, scryptParams);
    try {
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
        kdf: {
          salt: salt.toString('base64'),
          scryptParams,
        },
        cipher: {
          iv: iv.toString('base64'),
          tag: tag.toString('base64'),
          ct: ct.toString('base64'),
        },
      }, null, 2);
    } finally {
      transportKey.fill(0);
    }
  }

  return JSON.stringify({
    format: VAULT_KEY_FORMAT,
    encrypted: false,
    createdAt,
    masterKey: mk.toString('base64'),
    vault: sanitizedVault,
  }, null, 2);
}

const MAX_KEY_PAYLOAD_BYTES = 1048576;

async function importVaultKeyPayload(rawInput, exportPassword) {
  let jsonStr;
  if (typeof rawInput === 'string') {
    if (Buffer.byteLength(rawInput, 'utf8') > MAX_KEY_PAYLOAD_BYTES) {
      throw new Error('Arquivo de chave excede o limite de 1 MiB.');
    }
    jsonStr = rawInput;
  } else if (Buffer.isBuffer(rawInput) || ArrayBuffer.isView(rawInput)) {
    const rawBuf = toBuf(rawInput, 'rawInput');
    if (rawBuf.length > MAX_KEY_PAYLOAD_BYTES) {
      throw new Error('Arquivo de chave excede o limite de 1 MiB.');
    }
    jsonStr = rawBuf.toString('utf8');
  } else {
    throw new TypeError('rawInput deve ser uma string JSON ou Buffer');
  }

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

  let masterKey = null;
  let vault = null;
  try {
    if (obj.encrypted) {
      if (typeof exportPassword !== 'string' || exportPassword.length === 0) {
        throw Object.assign(new Error('Este arquivo de chave está protegido por senha.'), {
          code: 'EXPORT_PASSWORD_REQUIRED',
        });
      }
      if (!obj.kdf || typeof obj.kdf !== 'object' || !obj.cipher || typeof obj.cipher !== 'object') {
        throw new Error('Arquivo de chave cifrado incompleto (kdf/cipher ausentes).');
      }

      const salt = decodeField(obj.kdf.salt, 'kdf.salt');
      const scryptParams = assertScryptParams(obj.kdf.scryptParams ?? DEFAULT_SCRYPT_PARAMS);
      const iv = decodeField(obj.cipher.iv, 'cipher.iv');
      const tag = decodeField(obj.cipher.tag, 'cipher.tag');
      const ct = decodeField(obj.cipher.ct, 'cipher.ct');
      if (iv.length !== IV_SIZE || tag.length !== TAG_SIZE) {
        throw new Error('Parâmetros criptográficos inválidos no arquivo de chave.');
      }

      const transportKey = await deriveMasterKey(exportPassword, salt, scryptParams);
      let plainBuf;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', transportKey, iv);
        decipher.setAAD(KEYEXPORT_AAD);
        decipher.setAuthTag(tag);
        plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
      } catch {
        throw new Error('Senha de importação incorreta ou arquivo de chave corrompido.');
      } finally {
        transportKey.fill(0);
      }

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
      masterKey = Buffer.from(inner.masterKey, 'base64');
      vault = inner.vault ? sanitizeVaultMeta(inner.vault) : null;
    } else {
      if (typeof obj.masterKey !== 'string' || obj.masterKey.length === 0) {
        throw new Error('Arquivo de chave inválido (masterKey ausente).');
      }
      masterKey = Buffer.from(obj.masterKey, 'base64');
      vault = obj.vault ? sanitizeVaultMeta(obj.vault) : null;
    }

    if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_SIZE) {
      throw new Error(`masterKey inválida no arquivo de chave (esperado ${KEY_SIZE} bytes).`);
    }

    if (vault && vault.keyCheck && !verifyMasterKey(masterKey, vault.keyCheck)) {
      throw new Error('A chave importada não corresponde ao verificador (keyCheck) do cofre.');
    }

    return {
      masterKey,
      vault,
      encrypted: !!obj.encrypted,
    };
  } catch (err) {
    if (Buffer.isBuffer(masterKey)) masterKey.fill(0);
    throw err;
  }
}

module.exports = {
  ENC_BLOCK_SIZE,
  IV_SIZE,
  TAG_SIZE,
  OVERHEAD,
  PLAIN_BLOCK_SIZE,
  KEY_SIZE,
  SALT_SIZE,
  INDEX_MAGIC,
  DEFAULT_SCRYPT_PARAMS,
  assertScryptParams,
  sanitizeVaultMeta,
  generateSalt,
  deriveMasterKey,
  createKeyCheck,
  verifyMasterKey,
  generateFileKey,
  wrapFileKey,
  unwrapFileKey,
  buildBlockAad,
  encryptBlock,
  decryptBlock,
  ChunkEncryptor,
  createBlockEncryptStream,
  encryptedSizeForPlain,
  plainToEncryptedOffset,
  mapPlainRange,
  isEncryptedIndexPayload,
  encryptIndexPayload,
  decryptIndexPayload,
  exportVaultKeyPayload,
  importVaultKeyPayload,
};
