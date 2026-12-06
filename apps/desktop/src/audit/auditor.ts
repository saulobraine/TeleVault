// Main auditor class: chained ring buffer with HMAC-SHA256 and Merkle tree.

import * as crypto from 'node:crypto';
import { DEFAULT_MAX_EVENTS, GENESIS_HASH } from './constants';
import { AuditRingBuffer } from './ring-buffer';
import { AuditEvent } from './event';
import { MerkleTree } from './merkle-tree';
import { AuditHashPrimitives } from './hash-primitives';
import type {
  CryptoAuditorOptions,
  AuditStats,
  EventVerification,
  VerifyAllResult,
  SealedEvent,
  ProofStep,
} from './types';

interface SingleCheck {
  readonly event: SealedEvent;
  readonly hashValid: boolean;
  readonly hmacValid: boolean;
  readonly chainValid: boolean;
  readonly merkleValid: boolean;
  readonly proof: readonly ProofStep[];
}

function verifySingleAt(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  index: number,
  expectedPrev: string,
  rootHash: string
): SingleCheck {
  const event = ring.at(index);
  const expectedHash = AuditEvent.computeHash(event);
  const hashValid = AuditHashPrimitives.safeEqualHex(event.eventHash, expectedHash);
  const hmacValid = AuditHashPrimitives.safeEqualHex(
    event.hmac,
    AuditHashPrimitives.hmacSha256Hex(hmacKey, event.eventHash)
  );
  const chainValid = AuditHashPrimitives.safeEqualHex(event.prevHash, expectedPrev);
  const proof = merkleTree.getProof(index);
  const merkleValid = MerkleTree.verifyProof(event.eventHash, proof, rootHash);

  return { event, hashValid, hmacValid, chainValid, merkleValid, proof };
}

function verifyAllEvents(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  anchorHash: string
): VerifyAllResult {
  const rootHash = merkleTree.rootHash;
  const errors: Array<{ readonly id: number; readonly hashValid: boolean; readonly hmacValid: boolean; readonly chainValid: boolean; readonly merkleValid: boolean }> = [];
  let expectedPrev = anchorHash;

  for (let i = 0; i < ring.size; i++) {
    const check = verifySingleAt(ring, hmacKey, merkleTree, i, expectedPrev, rootHash);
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
    expectedPrev = check.event.eventHash;
  }

  return {
    valid: errors.length === 0,
    checked: ring.size,
    firstInvalidId: errors.length ? errors[0].id : null,
    rootHash,
    errors,
  };
}

export class CryptoAuditor {
  private readonly _ring: AuditRingBuffer;
  private readonly _hmacKey: Buffer;
  private readonly _maxEvents: number;
  readonly sessionId: string;

  private _nextId = 1;
  private _anchorHash: string;
  private _tailHash: string;
  private _merkleTree: MerkleTree;
  private _merkleDirty = false;

  constructor(options: CryptoAuditorOptions = {}) {
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this._ring = new AuditRingBuffer(maxEvents);
    this._hmacKey = this._resolveHmacKey(options.hmacKey);
    this._maxEvents = maxEvents;
    this.sessionId = options.sessionId || `0x${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    this._nextId = 1;
    this._anchorHash = GENESIS_HASH;
    this._tailHash = GENESIS_HASH;
    this._merkleTree = MerkleTree.empty();
    this._merkleDirty = false;
  }

  private _resolveHmacKey(hmacKey: Buffer | Uint8Array | undefined): Buffer {
    if (hmacKey === undefined) return crypto.randomBytes(32);

    const keyBuf = Buffer.from(hmacKey);
    if (keyBuf.length < 16) {
      throw new RangeError('hmacKey deve ter pelo menos 16 bytes');
    }
    return keyBuf;
  }

  private _ensureMerkle(): void {
    if (!this._merkleDirty) return;
    this._merkleTree = MerkleTree.fromHashes(this._ring.hashes());
    this._merkleDirty = false;
  }

  get rootHash(): string {
    this._ensureMerkle();
    return this._merkleTree.rootHash;
  }

  get maxEvents(): number {
    return this._maxEvents;
  }

  private _parseEntry(entry: unknown): {
    readonly level: string;
    readonly category: string;
    readonly message: string;
    readonly timestamp: string;
    readonly metadata: unknown;
  } {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError('entry deve ser um objeto');
    }
    const e = entry as Record<string, unknown>;
    const level = AuditEvent.normalizeLevel(e.level);
    const category = AuditEvent.normalizeCategory(e.category);
    const message = String(e.message ?? '').trim();
    if (!message) {
      throw new TypeError('entry.message é obrigatório');
    }
    const timestamp = e.timestamp ? new Date(e.timestamp as string).toISOString() : new Date().toISOString();
    return { level, category, message, timestamp, metadata: e.metadata };
  }

  /**
   * Appends a new cryptographic event to the chained ring buffer.
   */
  append(entry: unknown): SealedEvent {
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

  log(entry: unknown): SealedEvent {
    return this.append(entry);
  }

  getEvent(id: number): SealedEvent | null {
    return this._ring.findById(id);
  }

  /**
   * Lists retained events with optional level, category, or text search filters.
   */
  list(filter: { level?: unknown; category?: unknown; search?: unknown } = {}): SealedEvent[] {
    const normalized = AuditEvent.normalizeFilter(filter);
    return this._ring.filter((event) => AuditEvent.matchesFilter(event, normalized));
  }

  /**
   * Validates integrity, HMAC signature, chain linkage, and Merkle proof for a single event.
   */
  verifyEvent(id: number): EventVerification {
    const idx = this._ring.findIndexById(id);
    if (idx === -1) {
      return { valid: false, id, found: false, reason: 'Evento não encontrado no buffer atual' };
    }

    this._ensureMerkle();
    const rootHash = this.rootHash;
    const expectedPrev = idx === 0 ? this._anchorHash : this._ring.at(idx - 1).eventHash;

    const check = verifySingleAt(this._ring, this._hmacKey, this._merkleTree, idx, expectedPrev, rootHash);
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

  /**
   * Validates the entire retained chain (hashes, HMAC-SHA256, chaining, and Merkle tree).
   */
  verifyAll(): VerifyAllResult {
    this._ensureMerkle();
    return verifyAllEvents(this._ring, this._hmacKey, this._merkleTree, this._anchorHash);
  }

  /**
   * Returns aggregated metrics for the audit session.
   */
  stats(): AuditStats {
    const last = this._ring.lastEvent;
    const counts = this._ring.counts;
    return {
      total: counts.total,
      retained: this._ring.size,
      capacity: this._maxEvents,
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
  exportJson(pretty = true): string {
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
  exportText(): string {
    const header = [
      `# TeleVault Cryptographic Audit Log | Session: ${this.sessionId}`,
      `# RootHash: ${this.rootHash} | Retained: ${this._ring.size}/${this._maxEvents} | Total: ${this._ring.counts.total}`,
    ];
    const lines = this._ring.toArray().map((event) => AuditEvent.formatLine(event));
    return [...header, ...lines].join('\n');
  }

  /**
   * Clears retained events while preserving cryptographic chaining from the last hash.
   */
  clear(): void {
    this._anchorHash = this._tailHash;
    this._ring.clear();
    this._merkleTree = MerkleTree.empty();
    this._merkleDirty = false;
  }
}