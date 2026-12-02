'use strict';

// Registro de Auditoria Criptográfica do TeleVault (node:crypto nativo, zero dependências externas).
// Ring buffer com encadeamento HMAC-SHA256 e árvore de Merkle para verificação forense de integridade.

const crypto = require('node:crypto');

const DEFAULT_MAX_EVENTS = 2000;
const GENESIS_HASH = '0'.repeat(64);
const EMPTY_ROOT_HASH = '0'.repeat(64);

const VALID_LEVELS = Object.freeze(['OK', 'INFO', 'WARN', 'ERR']);
const VALID_CATEGORIES = Object.freeze([
  'CRYPTO',
  'MTPROTO',
  'MERKLE',
  'WIN_FSP',
  'KEY_DERIVATION',
]);

const METADATA_KEYS = Object.freeze([
  'algorithm',
  'cipher',
  'chunkId',
  'chunkSize',
  'sha256',
  'nonce',
  'mac',
  'channel',
]);

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmacSha256Hex(key, hexDigest) {
  return crypto.createHmac('sha256', key).update(Buffer.from(hexDigest, 'hex')).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeLevel(level) {
  const upper = String(level ?? 'INFO').trim().toUpperCase();
  if (!VALID_LEVELS.includes(upper)) {
    throw new RangeError(`Nível de auditoria inválido: "${level}". Use: ${VALID_LEVELS.join(', ')}`);
  }
  return upper;
}

function normalizeCategory(category) {
  const upper = String(category ?? 'CRYPTO').trim().toUpperCase();
  if (!VALID_CATEGORIES.includes(upper)) {
    throw new RangeError(`Categoria de auditoria inválida: "${category}". Use: ${VALID_CATEGORIES.join(', ')}`);
  }
  return upper;
}

function normalizeMetadata(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of METADATA_KEYS) {
    const val = src[key];
    out[key] = val === undefined ? null : val;
  }
  return out;
}

function canonicalEventPayload(event) {
  return JSON.stringify({
    id: event.id,
    timestamp: event.timestamp,
    level: event.level,
    category: event.category,
    message: event.message,
    metadata: normalizeMetadata(event.metadata),
    prevHash: event.prevHash,
  });
}

function computeEventHash(event) {
  return sha256Hex(Buffer.from(canonicalEventPayload(event), 'utf8'));
}

function merkleLeaf(eventHashHex) {
  return crypto
    .createHash('sha256')
    .update(Buffer.from([0x00]))
    .update(Buffer.from(eventHashHex, 'hex'))
    .digest();
}

function merkleNode(leftBuf, rightBuf) {
  return crypto
    .createHash('sha256')
    .update(Buffer.from([0x01]))
    .update(leftBuf)
    .update(rightBuf)
    .digest();
}

function buildMerkleLevels(eventHashes) {
  if (!eventHashes.length) return [];
  const levels = [eventHashes.map((h) => merkleLeaf(h))];
  let current = levels[0];
  while (current.length > 1) {
    const next = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i];
      const right = i + 1 < current.length ? current[i + 1] : current[i];
      next.push(merkleNode(left, right));
    }
    levels.push(next);
    current = next;
  }
  return levels;
}

function getMerkleProof(levels, index) {
  if (!levels.length || index < 0 || index >= levels[0].length) return [];
  const proof = [];
  let idx = index;
  for (let lvl = 0; lvl < levels.length - 1; lvl++) {
    const nodes = levels[lvl];
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    const sibling = siblingIdx < nodes.length ? nodes[siblingIdx] : nodes[idx];
    proof.push({
      position: isRight ? 'left' : 'right',
      hash: sibling.toString('hex'),
    });
    idx = Math.floor(idx / 2);
  }
  return proof;
}

function verifyMerkleProof(eventHashHex, proof, expectedRootHex) {
  if (!expectedRootHex || expectedRootHex === EMPTY_ROOT_HASH) return false;
  let current = merkleLeaf(eventHashHex);
  for (const step of proof) {
    if (!step || typeof step.hash !== 'string') return false;
    const sibling = Buffer.from(step.hash, 'hex');
    if (sibling.length !== 32) return false;
    current = step.position === 'left'
      ? merkleNode(sibling, current)
      : merkleNode(current, sibling);
  }
  return safeEqualHex(current.toString('hex'), expectedRootHex);
}

function formatTime(isoTimestamp) {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return String(isoTimestamp);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

class AuditLog {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEvents=2000] Capacidade máxima do ring buffer.
   * @param {Buffer|Uint8Array} [options.hmacKey] Chave de 32 bytes para assinatura HMAC-SHA256.
   * @param {string} [options.sessionId] Identificador da sessão de auditoria.
   */
  constructor(options = {}) {
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    if (!Number.isInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError('maxEvents deve ser um inteiro >= 1');
    }

    if (options.hmacKey !== undefined) {
      const keyBuf = Buffer.isBuffer(options.hmacKey)
        ? Buffer.from(options.hmacKey)
        : Buffer.from(options.hmacKey);
      if (keyBuf.length < 16) {
        throw new RangeError('hmacKey deve ter pelo menos 16 bytes');
      }
      this._hmacKey = keyBuf;
    } else {
      this._hmacKey = crypto.randomBytes(32);
    }

    this.maxEvents = maxEvents;
    this.sessionId = options.sessionId || `0x${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    this._events = [];
    this._byId = new Map();
    this._nextId = 1;
    this._anchorHash = GENESIS_HASH;
    this._tailHash = GENESIS_HASH;

    this._counts = { total: 0, ok: 0, info: 0, warn: 0, err: 0 };
    this._merkleLevels = [];
    this._merkleDirty = false;
  }

  _ensureMerkle() {
    if (!this._merkleDirty) return;
    const hashes = this._events.map((e) => e.eventHash);
    this._merkleLevels = buildMerkleLevels(hashes);
    this._merkleDirty = false;
  }

  get rootHash() {
    this._ensureMerkle();
    if (!this._merkleLevels.length) return EMPTY_ROOT_HASH;
    return this._merkleLevels[this._merkleLevels.length - 1][0].toString('hex');
  }

  /**
   * Registra um novo evento criptográfico no ring buffer encadeado.
   * @param {object} entry
   * @param {'OK'|'INFO'|'WARN'|'ERR'} [entry.level='INFO']
   * @param {'CRYPTO'|'MTPROTO'|'MERKLE'|'WIN_FSP'|'KEY_DERIVATION'} [entry.category='CRYPTO']
   * @param {string} entry.message
   * @param {object} [entry.metadata]
   * @param {string} [entry.timestamp]
   * @returns {object} Evento selado com prevHash, eventHash e hmac.
   */
  append(entry) {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError('entry deve ser um objeto');
    }
    const level = normalizeLevel(entry.level);
    const category = normalizeCategory(entry.category);
    const message = String(entry.message ?? '').trim();
    if (!message) {
      throw new TypeError('entry.message é obrigatório');
    }

    const timestamp = entry.timestamp ? new Date(entry.timestamp).toISOString() : new Date().toISOString();
    const id = this._nextId++;
    const prevHash = this._tailHash;
    const metadata = normalizeMetadata(entry.metadata);

    const baseEvent = {
      id,
      timestamp,
      level,
      category,
      message,
      metadata,
      prevHash,
    };

    const eventHash = computeEventHash(baseEvent);
    const hmac = hmacSha256Hex(this._hmacKey, eventHash);

    const sealed = Object.freeze({
      ...baseEvent,
      metadata: Object.freeze(metadata),
      eventHash,
      hmac,
    });

    if (this._events.length >= this.maxEvents) {
      const evicted = this._events.shift();
      this._byId.delete(evicted.id);
      this._anchorHash = evicted.eventHash;
    }

    this._events.push(sealed);
    this._byId.set(id, sealed);
    this._tailHash = eventHash;
    this._merkleDirty = true;

    this._counts.total += 1;
    this._counts[level.toLowerCase()] += 1;

    return sealed;
  }

  log(entry) {
    return this.append(entry);
  }

  getEvent(id) {
    return this._byId.get(id) || null;
  }

  /**
   * Lista eventos retidos com filtros opcionais de nível, categoria ou busca textual.
   * @param {object} [filter]
   * @returns {object[]}
   */
  list(filter = {}) {
    const level = filter.level ? String(filter.level).toUpperCase() : null;
    const category = filter.category ? String(filter.category).toUpperCase() : null;
    const search = filter.search ? String(filter.search).toLowerCase() : null;

    return this._events.filter((ev) => {
      if (level && ev.level !== level) return false;
      if (category && ev.category !== category) return false;
      if (search) {
        const hay = [
          ev.message,
          ev.eventHash,
          ev.prevHash,
          ev.metadata.chunkId,
          ev.metadata.sha256,
          ev.metadata.nonce,
          ev.metadata.mac,
          ev.metadata.channel,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });
  }

  /**
   * Valida a integridade, assinatura HMAC, encadeamento e prova de Merkle de um evento.
   * @param {number} id
   */
  verifyEvent(id) {
    const idx = this._events.findIndex((e) => e.id === id);
    if (idx === -1) {
      return {
        valid: false,
        id,
        found: false,
        reason: 'Evento não encontrado no buffer atual',
      };
    }

    const event = this._events[idx];
    const expectedHash = computeEventHash(event);
    const hashValid = safeEqualHex(event.eventHash, expectedHash);

    const expectedHmac = hmacSha256Hex(this._hmacKey, event.eventHash);
    const hmacValid = safeEqualHex(event.hmac, expectedHmac);

    const expectedPrev = idx === 0 ? this._anchorHash : this._events[idx - 1].eventHash;
    const chainValid = safeEqualHex(event.prevHash, expectedPrev);

    this._ensureMerkle();
    const rootHash = this.rootHash;
    const proof = getMerkleProof(this._merkleLevels, idx);
    const merkleValid = verifyMerkleProof(event.eventHash, proof, rootHash);

    const valid = hashValid && hmacValid && chainValid && merkleValid;
    return {
      valid,
      found: true,
      id: event.id,
      eventHash: event.eventHash,
      rootHash,
      hashValid,
      hmacValid,
      chainValid,
      merkleValid,
      proof,
    };
  }

  /**
   * Valida toda a cadeia retida (hashes, HMAC-SHA256, encadeamento e árvore de Merkle).
   */
  verifyAll() {
    this._ensureMerkle();
    const rootHash = this.rootHash;
    const errors = [];
    let expectedPrev = this._anchorHash;

    for (let i = 0; i < this._events.length; i++) {
      const ev = this._events[i];
      const expectedHash = computeEventHash(ev);
      const hashValid = safeEqualHex(ev.eventHash, expectedHash);
      const hmacValid = safeEqualHex(ev.hmac, hmacSha256Hex(this._hmacKey, ev.eventHash));
      const chainValid = safeEqualHex(ev.prevHash, expectedPrev);
      const proof = getMerkleProof(this._merkleLevels, i);
      const merkleValid = verifyMerkleProof(ev.eventHash, proof, rootHash);

      if (!hashValid || !hmacValid || !chainValid || !merkleValid) {
        errors.push({
          id: ev.id,
          hashValid,
          hmacValid,
          chainValid,
          merkleValid,
        });
      }
      expectedPrev = ev.eventHash;
    }

    return {
      valid: errors.length === 0,
      checked: this._events.length,
      firstInvalidId: errors.length ? errors[0].id : null,
      rootHash,
      errors,
    };
  }

  /**
   * Retorna métricas agregadas da sessão de auditoria.
   */
  stats() {
    const last = this._events.length ? this._events[this._events.length - 1] : null;
    return {
      total: this._counts.total,
      retained: this._events.length,
      capacity: this.maxEvents,
      ok: this._counts.ok,
      info: this._counts.info,
      warn: this._counts.warn,
      err: this._counts.err,
      rootHash: this.rootHash,
      lastEventId: last ? last.id : null,
      sessionId: this.sessionId,
    };
  }

  /**
   * Exporta o registro completo em JSON com metadados de sessão e Merkle Root.
   */
  exportJson(pretty = true) {
    const payload = {
      format: 'TVAUDIT1',
      exportedAt: new Date().toISOString(),
      sessionId: this.sessionId,
      anchorHash: this._anchorHash,
      rootHash: this.rootHash,
      stats: this.stats(),
      events: this._events,
    };
    return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  }

  /**
   * Exporta o registro em texto plano compatível com arquivo .log UTF-8.
   */
  exportText() {
    const header = [
      `# TeleVault Cryptographic Audit Log | Session: ${this.sessionId}`,
      `# RootHash: ${this.rootHash} | Retained: ${this._events.length}/${this.maxEvents} | Total: ${this._counts.total}`,
    ];
    const lines = this._events.map((ev) => {
      const metaParts = [];
      if (ev.metadata.chunkId) metaParts.push(`ChunkId=${ev.metadata.chunkId}`);
      if (ev.metadata.cipher) metaParts.push(`Cipher=${ev.metadata.cipher}`);
      if (ev.metadata.nonce) metaParts.push(`Nonce=${ev.metadata.nonce}`);
      if (ev.metadata.mac) metaParts.push(`MAC=${ev.metadata.mac}`);
      if (ev.metadata.channel) metaParts.push(`Channel=${ev.metadata.channel}`);
      const metaStr = metaParts.length ? ` | ${metaParts.join(' ')}` : '';
      return `[${formatTime(ev.timestamp)}] [${ev.level}] [${ev.category}] #${ev.id} ${ev.message}${metaStr} | Hash=${ev.eventHash}`;
    });
    return [...header, ...lines].join('\n');
  }

  /**
   * Limpa os eventos retidos mantendo o encadeamento criptográfico a partir do último hash.
   */
  clear() {
    this._anchorHash = this._tailHash;
    this._events = [];
    this._byId.clear();
    this._merkleLevels = [];
    this._merkleDirty = false;
  }
}

module.exports = {
  AuditLog,
  DEFAULT_MAX_EVENTS,
  GENESIS_HASH,
  EMPTY_ROOT_HASH,
  VALID_LEVELS,
  VALID_CATEGORIES,
  METADATA_KEYS,
};
