'use strict';
// Cryptographic and operational audit log service.
// Uses CryptoAuditor from ../audit when available, falling back to an in-memory hash-chained ring buffer.
import crypto = require('node:crypto');
import { CryptoAuditor, CryptoAuditorOptions, AuditStats, EventVerification, VerifyAllResult, SealedEvent, ProofStep, SingleCheck } from '../audit';

const MAX_BUILTIN_EVENTS = 500;
const MAX_LIST_LIMIT = 500;

export interface AuditEvent {
  id: string;
  ts: number;
  type: string;
  detail: unknown;
  meta: Record<string, unknown>;
  prevHash: string;
  verified: boolean;
  hash: string;
  level?: string;
  category?: string;
}

function resolveAuditLevel(type: string): string {
  if (/FAIL|ERRO/i.test(type)) return 'ERR';
  if (/WARN/i.test(type)) return 'WARN';
  if (/OK|UNLOCK|CONFIG|REKEY|IMPORT|CREATE/i.test(type)) return 'OK';
  return 'INFO';
}

function resolveAuditCategory(type: string): string {
  if (/INTEGRITY/i.test(type)) return 'MERKLE';
  if (/VAULT_CONFIG|VAULT_UNLOCK|VAULT_REKEY|KEY_IMPORT/i.test(type)) return 'KEY_DERIVATION';
  if (/FOLDER_CHANNEL/i.test(type)) return 'MTPROTO';
  return 'CRYPTO';
}

function toAuditEvent(ev: SealedEvent): AuditEvent {
  return {
    id: String(ev.id),
    ts: Date.parse(ev.timestamp) || Date.now(),
    type: ev.category || ev.level || 'AUDIT',
    detail: ev.message,
    meta: { ...ev.metadata },
    prevHash: ev.prevHash,
    verified: ev.level !== 'ERR',
    hash: ev.eventHash,
    level: ev.level,
    category: ev.category,
  };
}

function hashBuiltinEvent(ev: AuditEvent): string {
  const payload = JSON.stringify({
    id: ev.id,
    ts: ev.ts,
    type: ev.type,
    detail: ev.detail,
    meta: ev.meta,
    prevHash: ev.prevHash,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export class AuditService {
  private _store: CryptoAuditor | null;
  private _events: AuditEvent[];
  private _seq: number;
  private _rootHash: string;

  constructor() {
    this._store = new CryptoAuditor();
    this._events = [];
    this._seq = 0;
    this._rootHash = '0'.repeat(64);
  }

  record(type: string, detail: unknown, meta: Record<string, unknown> = {}): AuditEvent {
    if (this._store) return this._recordInStore(type, detail, meta);
    const seq = ++this._seq;
    const id = `EVT-${String(seq).padStart(5, '0')}`;
    const ts = Date.now();
    const prevHash = this._rootHash;
    const ev: AuditEvent = { id, ts, type, detail, meta, prevHash, verified: true, hash: '' };
    ev.hash = hashBuiltinEvent(ev);
    this._rootHash = ev.hash;
    this._events.push(ev);
    if (this._events.length > MAX_BUILTIN_EVENTS) this._events.shift();
    return ev;
  }

  private _recordInStore(type: string, detail: unknown, meta: Record<string, unknown>): AuditEvent {
    const result = this._store!.append({
      level: resolveAuditLevel(type),
      category: resolveAuditCategory(type),
      message: detail || type,
      metadata: {
        algorithm: meta.algorithm || 'AES-256-GCM',
        cipher: meta.cipher || null,
        chunkId: meta.chunkId || null,
        chunkSize: meta.chunkSize ?? null,
        sha256: meta.sha256 || null,
        nonce: meta.nonce || null,
        mac: meta.mac || null,
        channel: meta.channel || (meta.channelId ? String(meta.channelId) : null),
      },
    });
    return toAuditEvent(result);
  }

  metrics(): Record<string, unknown> {
    if (this._store) {
      const s = this._store.stats();
      return {
        disponivel: true,
        fonte: 'audit.js',
        ...s,
        totalEventos: s.total,
        verificados: s.ok + s.info,
        falhas: s.err,
        ultimoEvento: s.lastEventId ? { id: s.lastEventId } : null,
      };
    }
    return this._builtinMetrics();
  }

  private _builtinMetrics(): Record<string, unknown> {
    let verified = 0;
    let failed = 0;
    for (const ev of this._events) {
      const isFailure = ev.verified === false || /FAIL|ERRO/i.test(ev.type);
      if (isFailure) failed++;
      if (!isFailure) verified++;
    }
    const last = this._events.length ? this._events[this._events.length - 1] : null;
    return {
      disponivel: true,
      fonte: 'builtin',
      totalEventos: this._events.length,
      verificados: verified,
      falhas: failed,
      rootHash: this._rootHash,
      ultimoEvento: last ? { id: last.id, ts: last.ts, type: last.type } : null,
    };
  }

  listEvents(opts: {
    limit?: number;
    type?: string;
    query?: string;
    level?: string;
    category?: string;
    search?: string;
  } = {}): { events: AuditEvent[]; metrics: Record<string, unknown> } {
    const max = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(opts.limit) || 200));
    if (this._store) return this._listStoreEvents({ max, ...opts });
    return this._listBuiltinEvents({ max, ...opts });
  }

  private _listStoreEvents(opts: {
    max: number;
    type?: string;
    query?: string;
    level?: string;
    category?: string;
    search?: string;
  }): { events: AuditEvent[]; metrics: Record<string, unknown> } {
    let events = this._store!.list({
      level: opts.level,
      category: opts.category,
      search: opts.search !== undefined ? opts.search : opts.query,
    });
    if (opts.type && !opts.category) {
      const needle = String(opts.type).toLowerCase();
      events = events.filter((e) =>
        String(e.category).toLowerCase().includes(needle) ||
        String(e.message).toLowerCase().includes(needle)
      );
    }
    return { events: events.slice(-opts.max).reverse().map(toAuditEvent), metrics: this.metrics() };
  }

  private _listBuiltinEvents(opts: {
    max: number;
    type?: string;
    query?: string;
    level?: string;
    category?: string;
    search?: string;
  }): { events: AuditEvent[]; metrics: Record<string, unknown> } {
    let list = this._events;
    const catFilter = opts.category || opts.type;
    const searchFilter = opts.search !== undefined ? opts.search : opts.query;
    if (opts.level) {
      const lv = String(opts.level).toUpperCase();
      list = list.filter((e) => String(e.level || (/FAIL|ERRO/i.test(e.type) ? 'ERR' : 'OK')).toUpperCase() === lv);
    }
    if (catFilter) {
      const needle = String(catFilter).toLowerCase();
      list = list.filter((e) => String(e.category || e.type).toLowerCase().includes(needle));
    }
    if (searchFilter) {
      const q = String(searchFilter).toLowerCase();
      list = list.filter((e) =>
        String(e.id).toLowerCase().includes(q) ||
        String(e.type).toLowerCase().includes(q) ||
        String(e.detail).toLowerCase().includes(q) ||
        String(e.hash).toLowerCase().includes(q)
      );
    }
    return { events: list.slice(-opts.max).reverse(), metrics: this.metrics() };
  }

  verify(id?: string | number): Record<string, unknown> {
    if (this._store) return this._verifyStore(id);
    if (id) return this._verifySingleBuiltin(id);
    return this._verifyAllBuiltin();
  }

  private _verifyStore(id?: string | number): Record<string, unknown> {
    const hasId = id !== undefined && id !== null && id !== '';
    if (hasId) {
      const numId = typeof id === 'number' ? id : Number(id);
      if (!Number.isFinite(numId)) return { ok: false, error: 'ID inválido' };
      const res = this._store!.verifyEvent(numId);
      return { ok: res.valid, ...res, checkedAt: Date.now() };
    }
    const res = this._store!.verifyAll();
    return { ok: res.valid, ...res, checkedAt: Date.now() };
  }

  private _verifySingleBuiltin(id: string | number): Record<string, unknown> {
    const idx = this._events.findIndex((e) => e.id === id);
    if (idx === -1) throw new Error(`Evento de auditoria não encontrado: ${id}`);
    const ev = this._events[idx];
    const chainOk = idx === 0 || ev.prevHash === this._events[idx - 1].hash;
    const valid = hashBuiltinEvent(ev) === ev.hash && chainOk;
    ev.verified = valid;
    return { ok: valid, valid, id: ev.id, hash: ev.hash, prevHash: ev.prevHash, checkedAt: Date.now() };
  }

  private _verifyAllBuiltin(): Record<string, unknown> {
    let allValid = true;
    for (let i = 0; i < this._events.length; i++) {
      const ev = this._events[i];
      const chainOk = i === 0 || ev.prevHash === this._events[i - 1].hash;
      const ok = hashBuiltinEvent(ev) === ev.hash && chainOk;
      ev.verified = ok;
      if (!ok) allValid = false;
    }
    return { ok: allValid, valid: allValid, total: this._events.length, rootHash: this._rootHash, checkedAt: Date.now() };
  }
}