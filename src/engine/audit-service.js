'use strict';
// Cryptographic and operational audit log service.
// Uses AuditLog from src/audit.js when available, falling back to an in-memory hash-chained ring buffer.
const crypto = require('crypto');

let auditMod = null;
try { auditMod = require('../audit'); } catch {}

const MAX_BUILTIN_EVENTS = 500;
const MAX_LIST_LIMIT = 500;

function resolveAuditLevel(type) {
  if (/FAIL|ERRO/i.test(type)) return 'ERR';
  if (/WARN/i.test(type)) return 'WARN';
  if (/OK|UNLOCK|CONFIG|REKEY|IMPORT|CREATE/i.test(type)) return 'OK';
  return 'INFO';
}

function resolveAuditCategory(type) {
  if (/INTEGRITY/i.test(type)) return 'MERKLE';
  if (/VAULT_CONFIG|VAULT_UNLOCK|VAULT_REKEY|KEY_IMPORT/i.test(type)) return 'KEY_DERIVATION';
  if (/FOLDER_CHANNEL/i.test(type)) return 'MTPROTO';
  return 'CRYPTO';
}

function hashBuiltinEvent(ev) {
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

class AuditService {
  constructor() {
    this._store = auditMod && typeof auditMod.AuditLog === 'function' ? new auditMod.AuditLog() : null;
    this._events = [];
    this._seq = 0;
    this._rootHash = '0'.repeat(64);
  }

  record(type, detail, meta = {}) {
    if (this._store) return this._recordInStore(type, detail, meta);
    const seq = ++this._seq;
    const id = `EVT-${String(seq).padStart(5, '0')}`;
    const ts = Date.now();
    const prevHash = this._rootHash;
    const ev = { id, ts, type, detail, meta, prevHash, verified: true };
    ev.hash = hashBuiltinEvent(ev);
    this._rootHash = ev.hash;
    this._events.push(ev);
    if (this._events.length > MAX_BUILTIN_EVENTS) this._events.shift();
    return ev;
  }

  _recordInStore(type, detail, meta) {
    return this._store.append({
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
  }

  metrics() {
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

  _builtinMetrics() {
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

  listEvents({ limit = 200, type, query, level, category, search } = {}) {
    const max = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || 200));
    if (this._store) return this._listStoreEvents({ max, type, query, level, category, search });
    return this._listBuiltinEvents({ max, type, query, level, category, search });
  }

  _listStoreEvents({ max, type, query, level, category, search }) {
    let events = this._store.list({
      level,
      category,
      search: search !== undefined ? search : query,
    });
    if (type && !category) {
      const needle = String(type).toLowerCase();
      events = events.filter((e) =>
        String(e.category).toLowerCase().includes(needle) ||
        String(e.message).toLowerCase().includes(needle)
      );
    }
    return { events: events.slice(-max).reverse(), metrics: this.metrics() };
  }

  _listBuiltinEvents({ max, type, query, level, category, search }) {
    let list = this._events;
    const catFilter = category || type;
    const searchFilter = search !== undefined ? search : query;
    if (level) {
      const lv = String(level).toUpperCase();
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
    return { events: list.slice(-max).reverse(), metrics: this.metrics() };
  }

  verify(id) {
    if (this._store) return this._verifyStore(id);
    if (id) return this._verifySingleBuiltin(id);
    return this._verifyAllBuiltin();
  }

  _verifyStore(id) {
    const hasId = id !== undefined && id !== null && id !== '';
    if (hasId) {
      const numId = typeof id === 'number' ? id : Number(id);
      const res = this._store.verifyEvent(Number.isFinite(numId) ? numId : id);
      return { ok: res.valid, ...res, checkedAt: Date.now() };
    }
    const res = this._store.verifyAll();
    return { ok: res.valid, ...res, checkedAt: Date.now() };
  }

  _verifySingleBuiltin(id) {
    const idx = this._events.findIndex((e) => e.id === id);
    if (idx === -1) throw new Error(`Evento de auditoria não encontrado: ${id}`);
    const ev = this._events[idx];
    const chainOk = idx === 0 || ev.prevHash === this._events[idx - 1].hash;
    const valid = hashBuiltinEvent(ev) === ev.hash && chainOk;
    ev.verified = valid;
    return { ok: valid, valid, id: ev.id, hash: ev.hash, prevHash: ev.prevHash, checkedAt: Date.now() };
  }

  _verifyAllBuiltin() {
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

module.exports = { AuditService };
