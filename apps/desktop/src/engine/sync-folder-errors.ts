'use strict';
// Per-folder sync error registry backing syncInfo.errosPorPasta.
// Spec: docs/syncinfo-folder-error-contract.md — closed code union, fixed
// producer catalog messages, allowlist mapping. Exception text from failures
// never reaches a snapshot: only the mapped code and the catalog message.

export type FolderSyncErrorCode =
  | 'sync-paused'
  | 'merge-conflict-blocked'
  | 'remote-index-locked'
  | 'verify-mismatch'
  | 'io-failed'
  | 'job-failed'
  | 'unknown';

export type FolderSyncErrorKind = 'conflict' | 'error';

export interface FolderSyncError {
  code: FolderSyncErrorCode;
  kind: FolderSyncErrorKind;
  retryable: boolean;
  message: string;
  at: number;
  count: number;
}

const ERROR_KINDS: Record<FolderSyncErrorCode, FolderSyncErrorKind> = {
  'sync-paused': 'error',
  'merge-conflict-blocked': 'conflict',
  'remote-index-locked': 'error',
  'verify-mismatch': 'error',
  'io-failed': 'error',
  'job-failed': 'error',
  unknown: 'error',
};

const ERROR_RETRYABLE: Record<FolderSyncErrorCode, boolean> = {
  'sync-paused': false,
  'merge-conflict-blocked': false,
  'remote-index-locked': false,
  'verify-mismatch': true,
  'io-failed': true,
  'job-failed': true,
  unknown: false,
};

const ERROR_MESSAGES: Record<FolderSyncErrorCode, string> = {
  'sync-paused': 'Sincronização pausada.',
  'merge-conflict-blocked': 'Conflito de merge pendente; sincronização travada até resolver.',
  'remote-index-locked': 'Índice remoto bloqueado; desbloqueie o cofre para continuar.',
  'verify-mismatch': 'Arquivo alterado durante a leitura; sincronização do item falhou.',
  'io-failed': 'Falha de leitura ou escrita.',
  'job-failed': 'Falha ao sincronizar a pasta.',
  unknown: 'Erro desconhecido ao sincronizar a pasta.',
};

const TOKEN_TO_CODE: Record<string, FolderSyncErrorCode> = {
  'sync-paused': 'sync-paused',
  SyncPausedError: 'sync-paused',
  'merge-conflict-blocked': 'merge-conflict-blocked',
  'remote-index-locked': 'remote-index-locked',
  'headless-remote-index-locked': 'remote-index-locked',
  'verify-mismatch': 'verify-mismatch',
  'io-failed': 'io-failed',
};

const MAX_ERROR_COUNT = 9999;

/** Maps a producer/protocol token to a contract code; unmapped tokens return null. */
export function codeForKnownToken(token: unknown): FolderSyncErrorCode | null {
  if (typeof token !== 'string') return null;
  if (Object.hasOwn(TOKEN_TO_CODE, token)) return TOKEN_TO_CODE[token];
  if (token.includes('verify-mismatch')) return 'verify-mismatch';
  return null;
}

/** Allowlist mapping from a thrown value: reads only `name`/`code`, never `message`. */
export function codeForKnownError(error: unknown): FolderSyncErrorCode | null {
  if (!error || typeof error !== 'object') return null;
  const name = (error as { name?: unknown }).name;
  if (name === 'SyncPausedError') return 'sync-paused';
  return codeForKnownToken((error as { code?: unknown }).code);
}

/** Ephemeral per-folder error state; counts repeat occurrences of the same code. */
export class FolderErrorRegistry {
  private readonly entries = new Map<string, FolderSyncError>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  record(chave: string, code: FolderSyncErrorCode): void {
    const existing = this.entries.get(chave);
    if (!existing || existing.code !== code) {
      this.entries.set(chave, { code, kind: ERROR_KINDS[code], retryable: ERROR_RETRYABLE[code], message: ERROR_MESSAGES[code], at: this.now(), count: 1 });
      return;
    }
    existing.at = this.now();
    existing.count = Math.min(MAX_ERROR_COUNT, existing.count + 1);
  }

  recordFailure(chave: string, error: unknown, fallback: FolderSyncErrorCode = 'unknown'): void {
    this.record(chave, codeForKnownError(error) ?? fallback);
  }

  recordToken(chave: string, token: string, fallback: FolderSyncErrorCode = 'job-failed'): void {
    this.record(chave, codeForKnownToken(token) ?? fallback);
  }

  clear(chave: string): void {
    this.entries.delete(chave);
  }

  clearByCode(code: FolderSyncErrorCode): void {
    for (const [chave, entry] of this.entries) {
      if (entry.code === code) this.entries.delete(chave);
    }
  }

  snapshot(): Record<string, FolderSyncError> | null {
    if (this.entries.size === 0) return null;
    const out: Record<string, FolderSyncError> = {};
    for (const [chave, entry] of this.entries) out[chave] = { ...entry };
    return out;
  }
}
