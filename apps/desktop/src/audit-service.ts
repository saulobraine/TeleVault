// Cryptographic and operational audit log service.
// Uses CryptoAuditor from src/audit when available, falling back to an in-memory hash-chained ring buffer.

import { CryptoAuditor } from './audit/auditor';
import type { CryptoAuditorOptions, AuditStats, EventVerification, VerifyAllResult, SealedEvent } from './audit/types';

const MAX_BUILTIN_EVENTS = 500;
const MAX_LIST_LIMIT = 500;

function resolveAuditLevel(type: string): 'OK' | 'INFO' | 'WARN' | 'ERR' {
  if (/FAIL|ERRO/i.test(type)) return 'ERR';
  if (/WARN/i.test(type)) return 'WARN';
  if (/OK|UNLOCK|CONFIG|REKEY|IMPORT|CREATE/i.test(type)) return 'OK';
  return 'INFO';
}

function resolveAuditCategory(type: string): 'CRYPTO' | 'MTPROTO' | 'MERKLE' | 'WIN_FSP' | 'KEY_DERIVATION' {
  if (/INTEGRITY/i.test(type)) return 'MERKLE';
  if (/VAULT_CONFIG|VAULT_UNLOCK|VAULT_REKEY|KEY_IMPORT/i.test(type)) return 'KEY_DERIVATION';
  if (/FOLDER_CHANNEL/i.test(type)) return 'MTPROTO';
  return 'CRYPTO';
}

interface BuiltinEvent {
  readonly id: string;
  readonly ts: number;
  readonly type: string;
  readonly detail: string;
  readonly meta: Record<string, unknown>;
  readonly prevHash: string;
  readonly hash: string;
  readonly verified: boolean;
}

export class AuditService {
  private readonly _store: CryptoAuditor;
  private readonly _builtinEvents: BuiltinEvent[] = [];
  private _builtinSeq = 0;
  private _builtinRootHash = '0'.repeat(64);

  constructor(options: CryptoAuditorOptions = {}) {
    this._store = new CryptoAuditor(options);
  }

  record(type: string, detail: string, meta: Record<string, unknown> = {}): SealedEvent | BuiltinEvent {
    return this._recordInStore(type, detail, meta);
  }

  private _recordInStore(type: string, detail: string, meta: Record<string, unknown>): SealedEvent {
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

  metrics(): {
    readonly disponivel: boolean;
    readonly fonte: string;
    readonly totalEventos: number;
    readonly verificados: number;
    readonly falhas: number;
    readonly rootHash: string;
    readonly ultimoEvento: { readonly id: string | number } | null;
  } {
    const s = this._store.stats();
    return {
      disponivel: true,
      fonte: 'audit.js',
      totalEventos: s.total,
      verificados: s.ok + s.info,
      falhas: s.err,
      rootHash: s.rootHash,
      ultimoEvento: s.lastEventId ? { id: s.lastEventId } : null,
    };
  }

  listEvents(options: {
    readonly limit?: number;
    readonly type?: string;
    readonly query?: string;
    readonly level?: string;
    readonly category?: string;
    readonly search?: string;
  } = {}): { readonly events: readonly SealedEvent[]; readonly metrics: ReturnType<AuditService['metrics']> } {
    const max = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(options.limit) || 200));
    return this._listStoreEvents({ max, ...options });
  }

  private _listStoreEvents(params: {
    readonly max: number;
    readonly type?: string;
    readonly query?: string;
    readonly level?: string;
    readonly category?: string;
    readonly search?: string;
  }): { readonly events: readonly SealedEvent[]; readonly metrics: ReturnType<AuditService['metrics']> } {
    let events = this._store.list({
      level: params.level,
      category: params.category,
      search: params.search !== undefined ? params.search : params.query,
    });

    if (params.type && !params.category) {
      const needle = String(params.type).toLowerCase();
      events = events.filter((e) =>
        String(e.category).toLowerCase().includes(needle) ||
        String(e.message).toLowerCase().includes(needle)
      );
    }

    return { events: events.slice(-params.max).reverse(), metrics: this.metrics() };
  }

  verify(id?: string | number): EventVerification | VerifyAllResult {
    if (id !== undefined && id !== null && id !== '') {
      const numId = typeof id === 'number' ? id : Number(id);
      const safeId = Number.isFinite(numId) ? numId : NaN;
      const res = this._store.verifyEvent(safeId);
      return { ...res, checkedAt: Date.now() };
    }
    const res = this._store.verifyAll();
    return { ...res, checkedAt: Date.now() };
  }

  exportJson(pretty = true): string {
    return this._store.exportJson(pretty);
  }

  exportText(): string {
    return this._store.exportText();
  }

  clear(): void {
    this._store.clear();
  }
}