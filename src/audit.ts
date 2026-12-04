'use strict';

// TeleVault Cryptographic Audit Log (native node:crypto, zero external dependencies).
// Bounded ring buffer with HMAC-SHA256 chaining and Merkle tree for forensic integrity verification.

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

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const HEX_PATTERN = /^[0-9a-f]+$/i;

class AuditHashPrimitives {
  static sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
  }

  static hmacSha256Hex(key, hexDigest) {
    return crypto.createHmac('sha256', key).update(Buffer.from(hexDigest, 'hex')).digest('hex');
  }

  static safeEqualHex(leftHex, rightHex) {
    if (typeof leftHex !== 'string' || typeof rightHex !== 'string') return false;
    if (leftHex.length !== rightHex.length || leftHex.length === 0 || leftHex.length % 2 !== 0) return false;
    if (!HEX_PATTERN.test(leftHex) || !HEX_PATTERN.test(rightHex)) return false;

    const bufA = Buffer.from(leftHex, 'hex');
    const bufB = Buffer.from(rightHex, 'hex');
    if (bufA.length !== bufB.length) return false;

    return crypto.timingSafeEqual(bufA, bufB);
  }

  static hashLeaf(eventHashHex) {
    return crypto
      .createHash('sha256')
      .update(LEAF_PREFIX)
      .update(Buffer.from(eventHashHex, 'hex'))
      .digest();
  }

  static hashNode(leftBuf, rightBuf) {
    return crypto
      .createHash('sha256')
      .update(NODE_PREFIX)
      .update(leftBuf)
      .update(rightBuf)
      .digest();
  }
}

class MerkleTree {
  constructor(levels) {
    this._levels = levels;
  }

  static empty() {
    return new MerkleTree([]);
  }

  static fromHashes(eventHashes) {
    if (!eventHashes.length) return MerkleTree.empty();

    const leaves = eventHashes.map((hash) => AuditHashPrimitives.hashLeaf(hash));
    return new MerkleTree(MerkleTree._buildAllLevels(leaves));
  }

  static _buildAllLevels(leaves) {
    const levels = [leaves];
    let current = leaves;
    while (current.length > 1) {
      current = MerkleTree._buildNextLevel(current);
      levels.push(current);
    }
    return levels;
  }

  static _buildNextLevel(level) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(MerkleTree._hashPair(level, i));
    }
    return next;
  }

  static _hashPair(level, index) {
    const left = level[index];
    const right = index + 1 < level.length ? level[index + 1] : left;
    return AuditHashPrimitives.hashNode(left, right);
  }

  static _createProofStep(nodes, index) {
    const isRight = index % 2 === 1;
    const siblingIdx = isRight ? index - 1 : index + 1;
    const sibling = siblingIdx < nodes.length ? nodes[siblingIdx] : nodes[index];
    return {
      position: isRight ? 'left' : 'right',
      hash: sibling.toString('hex'),
    };
  }

  static _applyProofStep(current, step) {
    if (!current || !step || typeof step.hash !== 'string') return null;

    const sibling = Buffer.from(step.hash, 'hex');
    if (sibling.length !== 32) return null;

    return step.position === 'left'
      ? AuditHashPrimitives.hashNode(sibling, current)
      : AuditHashPrimitives.hashNode(current, sibling);
  }

  static verifyProof(eventHashHex, proof, expectedRootHex) {
    if (!expectedRootHex || expectedRootHex === EMPTY_ROOT_HASH) return false;

    const initial = AuditHashPrimitives.hashLeaf(eventHashHex);
    const root = proof.reduce(
      (acc, step) => MerkleTree._applyProofStep(acc, step),
      initial
    );
    if (!root) return false;

    return AuditHashPrimitives.safeEqualHex(root.toString('hex'), expectedRootHex);
  }

  get rootHash() {
    if (!this._levels.length) return EMPTY_ROOT_HASH;
    return this._levels[this._levels.length - 1][0].toString('hex');
  }

  getProof(index) {
    if (!this._levels.length || index < 0 || index >= this._levels[0].length) return [];

    const proof = [];
    let idx = index;
    for (let lvl = 0; lvl < this._levels.length - 1; lvl++) {
      proof.push(MerkleTree._createProofStep(this._levels[lvl], idx));
      idx = Math.floor(idx / 2);
    }
    return proof;
  }
}

class AuditEvent {
  static normalizeLevel(level) {
    const upper = String(level ?? 'INFO').trim().toUpperCase();
    if (!VALID_LEVELS.includes(upper)) {
      throw new RangeError(`Nível de auditoria inválido: "${level}". Use: ${VALID_LEVELS.join(', ')}`);
    }
    return upper;
  }

  static normalizeCategory(category) {
    const upper = String(category ?? 'CRYPTO').trim().toUpperCase();
    if (!VALID_CATEGORIES.includes(upper)) {
      throw new RangeError(`Categoria de auditoria inválida: "${category}". Use: ${VALID_CATEGORIES.join(', ')}`);
    }
    return upper;
  }

  static normalizeMetadata(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return Object.fromEntries(
      METADATA_KEYS.map((key) => [key, src[key] === undefined ? null : src[key]])
    );
  }

  static canonicalPayload(event) {
    return JSON.stringify({
      id: event.id,
      timestamp: event.timestamp,
      level: event.level,
      category: event.category,
      message: event.message,
      metadata: AuditEvent.normalizeMetadata(event.metadata),
      prevHash: event.prevHash,
    });
  }

  static computeHash(event) {
    return AuditHashPrimitives.sha256Hex(Buffer.from(AuditEvent.canonicalPayload(event), 'utf8'));
  }

  static createSealed({ id, timestamp, level, category, message, metadata, prevHash, hmacKey }) {
    const normalizedMeta = AuditEvent.normalizeMetadata(metadata);
    const baseEvent = {
      id,
      timestamp,
      level,
      category,
      message,
      metadata: normalizedMeta,
      prevHash,
    };
    const eventHash = AuditEvent.computeHash(baseEvent);
    const hmac = AuditHashPrimitives.hmacSha256Hex(hmacKey, eventHash);

    return Object.freeze({
      ...baseEvent,
      metadata: Object.freeze(normalizedMeta),
      eventHash,
      hmac,
    });
  }

  static normalizeFilter(filter = {}) {
    return {
      level: filter.level ? String(filter.level).toUpperCase() : null,
      category: filter.category ? String(filter.category).toUpperCase() : null,
      search: filter.search ? String(filter.search).toLowerCase() : null,
    };
  }

  static matchesFilter(event, normalizedFilter) {
    if (normalizedFilter.level && event.level !== normalizedFilter.level) return false;
    if (normalizedFilter.category && event.category !== normalizedFilter.category) return false;
    if (!normalizedFilter.search) return true;

    return AuditEvent._searchHaystack(event).includes(normalizedFilter.search);
  }

  static _searchHaystack(event) {
    return [
      event.message,
      event.eventHash,
      event.prevHash,
      event.metadata.chunkId,
      event.metadata.sha256,
      event.metadata.nonce,
      event.metadata.mac,
      event.metadata.channel,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
  }

  static formatTime(isoTimestamp) {
    const d = new Date(isoTimestamp);
    if (Number.isNaN(d.getTime())) return String(isoTimestamp);

    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  static _formatMetadataParts(metadata) {
    const pairs = [
      ['ChunkId', metadata.chunkId],
      ['Cipher', metadata.cipher],
      ['Nonce', metadata.nonce],
      ['MAC', metadata.mac],
      ['Channel', metadata.channel],
    ];
    return pairs
      .filter(([, value]) => Boolean(value))
      .map(([label, value]) => `${label}=${value}`);
  }

  static formatLine(event) {
    const metaParts = AuditEvent._formatMetadataParts(event.metadata);
    const metaStr = metaParts.length ? ` | ${metaParts.join(' ')}` : '';
    return `[${AuditEvent.formatTime(event.timestamp)}] [${event.level}] [${event.category}] #${event.id} ${event.message}${metaStr} | Hash=${event.eventHash}`;
  }
}

class AuditRingBuffer {
  constructor(maxEvents) {
    if (!Number.isInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError('maxEvents deve ser um inteiro >= 1');
    }
    this._capacity = maxEvents;
    this._events = [];
    this._byId = new Map();
    this._counts = { total: 0, ok: 0, info: 0, warn: 0, err: 0 };
  }

  get capacity() {
    return this._capacity;
  }

  get size() {
    return this._events.length;
  }

  get counts() {
    return this._counts;
  }

  get lastEvent() {
    if (!this._events.length) return null;
    return this._events[this._events.length - 1];
  }

  push(sealedEvent) {
    const evicted = this._evictIfFull();
    this._events.push(sealedEvent);
    this._byId.set(sealedEvent.id, sealedEvent);
    this._counts.total += 1;
    this._counts[sealedEvent.level.toLowerCase()] += 1;
    return evicted;
  }

  _evictIfFull() {
    if (this._events.length < this._capacity) return null;

    const evicted = this._events.shift();
    this._byId.delete(evicted.id);
    return evicted;
  }

  findById(id) {
    return this._byId.get(id) || null;
  }

  findIndexById(id) {
    return this._events.findIndex((event) => event.id === id);
  }

  at(index) {
    return this._events[index];
  }

  hashes() {
    return this._events.map((event) => event.eventHash);
  }

  filter(predicate) {
    return this._events.filter(predicate);
  }

  toArray() {
    return this._events;
  }

  clear() {
    this._events = [];
    this._byId.clear();
  }
}

class CryptoAuditor {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEvents=2000] Ring buffer maximum capacity.
   * @param {Buffer|Uint8Array} [options.hmacKey] 32-byte key for HMAC-SHA256 signing.
   * @param {string} [options.sessionId] Audit session identifier.
   */
  constructor(options = {}) {
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this._ring = new AuditRingBuffer(maxEvents);
    this._hmacKey = this._resolveHmacKey(options.hmacKey);
    this.maxEvents = maxEvents;
    this.sessionId = options.sessionId || `0x${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    this._nextId = 1;
    this._anchorHash = GENESIS_HASH;
    this._tailHash = GENESIS_HASH;
    this._merkleTree = MerkleTree.empty();
    this._merkleDirty = false;
  }

  _resolveHmacKey(hmacKey) {
    if (hmacKey === undefined) return crypto.randomBytes(32);

    const keyBuf = Buffer.from(hmacKey);
    if (keyBuf.length < 16) {
      throw new RangeError('hmacKey deve ter pelo menos 16 bytes');
    }
    return keyBuf;
  }

  _ensureMerkle() {
    if (!this._merkleDirty) return;

    this._merkleTree = MerkleTree.fromHashes(this._ring.hashes());
    this._merkleDirty = false;
  }

  get rootHash() {
    this._ensureMerkle();
    return this._merkleTree.rootHash;
  }

  _parseEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError('entry deve ser um objeto');
    }
    const level = AuditEvent.normalizeLevel(entry.level);
    const category = AuditEvent.normalizeCategory(entry.category);
    const message = String(entry.message ?? '').trim();
    if (!message) {
      throw new TypeError('entry.message é obrigatório');
    }
    const timestamp = entry.timestamp ? new Date(entry.timestamp).toISOString() : new Date().toISOString();
    return { level, category, message, timestamp, metadata: entry.metadata };
  }

  /**
   * Appends a new cryptographic event to the chained ring buffer.
   */
  append(entry) {
    const parsed = this._parseEntry(entry);
    const sealed = AuditEvent.createSealed({
      id: this._nextId++,
      timestamp: parsed.timestamp,
      level: parsed.level,
      category: parsed.category,
      message: parsed.message,
      metadata: parsed.metadata,
      prevHash: this._tailHash,
      hmacKey: this._hmacKey,
    });

    const evicted = this._ring.push(sealed);
    if (evicted) this._anchorHash = evicted.eventHash;

    this._tailHash = sealed.eventHash;
    this._merkleDirty = true;
    return sealed;
  }

  log(entry) {
    return this.append(entry);
  }

  getEvent(id) {
    return this._ring.findById(id);
  }

  /**
   * Lists retained events with optional level, category, or text search filters.
   */
  list(filter = {}) {
    const normalized = AuditEvent.normalizeFilter(filter);
    return this._ring.filter((event) => AuditEvent.matchesFilter(event, normalized));
  }

  _verifySingleAt(index, expectedPrev, rootHash) {
    const event = this._ring.at(index);
    const expectedHash = AuditEvent.computeHash(event);
    const hashValid = AuditHashPrimitives.safeEqualHex(event.eventHash, expectedHash);
    const hmacValid = AuditHashPrimitives.safeEqualHex(
      event.hmac,
      AuditHashPrimitives.hmacSha256Hex(this._hmacKey, event.eventHash)
    );
    const chainValid = AuditHashPrimitives.safeEqualHex(event.prevHash, expectedPrev);
    const proof = this._merkleTree.getProof(index);
    const merkleValid = MerkleTree.verifyProof(event.eventHash, proof, rootHash);

    return { event, hashValid, hmacValid, chainValid, merkleValid, proof };
  }

  /**
   * Validates integrity, HMAC signature, chain linkage, and Merkle proof for a single event.
   */
  verifyEvent(id) {
    const idx = this._ring.findIndexById(id);
    if (idx === -1) {
      return { valid: false, id, found: false, reason: 'Evento não encontrado no buffer atual' };
    }

    this._ensureMerkle();
    const rootHash = this.rootHash;
    const expectedPrev = idx === 0 ? this._anchorHash : this._ring.at(idx - 1).eventHash;
    const check = this._verifySingleAt(idx, expectedPrev, rootHash);
    const valid = check.hashValid && check.hmacValid && check.chainValid && check.merkleValid;

    return {
      valid,
      found: true,
      id: check.event.id,
      eventHash: check.event.eventHash,
      rootHash,
      hashValid: check.hashValid,
      hmacValid: check.hmacValid,
      chainValid: check.chainValid,
      merkleValid: check.merkleValid,
      proof: check.proof,
    };
  }

  _collectVerificationError(index, expectedPrev, rootHash, errors) {
    const check = this._verifySingleAt(index, expectedPrev, rootHash);
    const allValid = check.hashValid && check.hmacValid && check.chainValid && check.merkleValid;
    if (!allValid) {
      errors.push({
        id: check.event.id,
        hashValid: check.hashValid,
        hmacValid: check.hmacValid,
        chainValid: check.chainValid,
        merkleValid: check.merkleValid,
      });
    }
    return check.event.eventHash;
  }

  /**
   * Validates the entire retained chain (hashes, HMAC-SHA256, chaining, and Merkle tree).
   */
  verifyAll() {
    this._ensureMerkle();
    const rootHash = this.rootHash;
    const errors = [];
    let expectedPrev = this._anchorHash;

    for (let i = 0; i < this._ring.size; i++) {
      expectedPrev = this._collectVerificationError(i, expectedPrev, rootHash, errors);
    }

    return {
      valid: errors.length === 0,
      checked: this._ring.size,
      firstInvalidId: errors.length ? errors[0].id : null,
      rootHash,
      errors,
    };
  }

  /**
   * Returns aggregated metrics for the audit session.
   */
  stats() {
    const last = this._ring.lastEvent;
    const counts = this._ring.counts;
    return {
      total: counts.total,
      retained: this._ring.size,
      capacity: this.maxEvents,
      ok: counts.ok,
      info: counts.info,
      warn: counts.warn,
      err: counts.err,
      rootHash: this.rootHash,
      lastEventId: last ? last.id : null,
      sessionId: this.sessionId,
    };
  }

  /**
   * Exports the full audit log as JSON with session metadata and Merkle Root.
   */
  exportJson(pretty = true) {
    const payload = {
      format: 'TVAUDIT1',
      exportedAt: new Date().toISOString(),
      sessionId: this.sessionId,
      anchorHash: this._anchorHash,
      rootHash: this.rootHash,
      stats: this.stats(),
      events: this._ring.toArray(),
    };
    return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  }

  /**
   * Exports the audit log in plain UTF-8 .log text format.
   */
  exportText() {
    const header = [
      `# TeleVault Cryptographic Audit Log | Session: ${this.sessionId}`,
      `# RootHash: ${this.rootHash} | Retained: ${this._ring.size}/${this.maxEvents} | Total: ${this._ring.counts.total}`,
    ];
    const lines = this._ring.toArray().map((event) => AuditEvent.formatLine(event));
    return [...header, ...lines].join('\n');
  }

  /**
   * Clears retained events while preserving cryptographic chaining from the last hash.
   */
  clear() {
    this._anchorHash = this._tailHash;
    this._ring.clear();
    this._merkleTree = MerkleTree.empty();
    this._merkleDirty = false;
  }
}

module.exports = {
  CryptoAuditor,
  AuditRingBuffer,
  AuditEvent,
  MerkleTree,
  AuditHashPrimitives,
  // Compatibility alias
  AuditLog: CryptoAuditor,
  DEFAULT_MAX_EVENTS,
  GENESIS_HASH,
  EMPTY_ROOT_HASH,
  VALID_LEVELS,
  VALID_CATEGORIES,
  METADATA_KEYS,
};
