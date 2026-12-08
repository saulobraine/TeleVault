'use strict';
// Guard against Telegram Global Auto-Delete / channel TTL wiping stored parts or index.
import { Api } from 'telegram';

export type TtlLogger = (...args: unknown[]) => void;

/** Minimal MTProto client surface needed to inspect and clear channel TTL. */
export interface TtlClient {
  invoke(request: unknown): Promise<unknown>;
}

/** Warning payload emitted when auto-delete remains active on a channel. */
export interface AutoDeleteWarning {
  ttlPeriod: number;
  message: string;
}

/** Options controlling TTL inspection and warning delivery. */
export interface EnsureNoAutoDeleteOptions {
  isNew?: boolean;
  onAutoDeleteWarning?: (warning: AutoDeleteWarning) => void;
}

/** Outcome of {@link ensureNoAutoDelete}. */
export interface EnsureNoAutoDeleteResult {
  ttlPeriod: number;
  disabled: boolean;
  warning: string | null;
}

interface FullChannelResponse {
  fullChat?: {
    ttlPeriod?: unknown;
  };
}

interface RpcErrorLike {
  errorMessage?: unknown;
  message?: unknown;
}

function extractErrorReason(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const rpcErr = err as RpcErrorLike;
  if (typeof rpcErr.errorMessage === 'string' && rpcErr.errorMessage) return rpcErr.errorMessage;
  if (typeof rpcErr.message === 'string' && rpcErr.message) return rpcErr.message;
  return String(err);
}

function parseTtlPeriod(response: unknown): number {
  if (!response || typeof response !== 'object') return 0;
  const full = (response as FullChannelResponse).fullChat;
  if (!full || typeof full.ttlPeriod !== 'number') return 0;
  if (!Number.isFinite(full.ttlPeriod) || full.ttlPeriod <= 0) return 0;
  return full.ttlPeriod;
}

async function readChannelTtlPeriod(client: TtlClient, peer: unknown, log: TtlLogger): Promise<number | null> {
  try {
    const response = await client.invoke(new Api.channels.GetFullChannel({ channel: peer as Api.TypeInputChannel }));
    return parseTtlPeriod(response);
  } catch (err) {
    log('Não foi possível consultar ttlPeriod do canal:', extractErrorReason(err));
    return null;
  }
}

async function disableHistoryTtl(client: TtlClient, peer: unknown): Promise<string | null> {
  try {
    await client.invoke(new Api.messages.SetHistoryTTL({ peer: peer as Api.TypeInputPeer, period: 0 }));
    return null;
  } catch (err) {
    return extractErrorReason(err);
  }
}

function formatAutoDeleteWarning(ttlPeriod: number | null, reason: string): string {
  const ttlLabel = ttlPeriod && ttlPeriod > 0 ? `${ttlPeriod}s` : 'ativo';
  return (
    `AVISO CRÍTICO: Auto-exclusão do Telegram (${ttlLabel}) não pôde ser desativada (${reason}). ` +
    'Há risco de perda permanente dos arquivos e do índice. ' +
    'Desative a auto-exclusão manualmente no Telegram (Configurações -> Privacidade e Segurança -> Auto-excluir mensagens).'
  );
}

/**
 * Inspects a channel's `ttlPeriod` and disables auto-delete (`SetHistoryTTL` with `period: 0`)
 * when `ttlPeriod > 0` or when the channel was just created. Never throws on permission errors;
 * instead logs a clear PT-BR data-loss warning and notifies `onAutoDeleteWarning`.
 */
export async function ensureNoAutoDelete(
  client: TtlClient,
  peer: unknown,
  log: TtlLogger,
  options: EnsureNoAutoDeleteOptions = {}
): Promise<EnsureNoAutoDeleteResult> {
  const ttlPeriod = await readChannelTtlPeriod(client, peer, log);
  const hasActiveTtl = ttlPeriod !== null && ttlPeriod > 0;
  if (!options.isNew && !hasActiveTtl) {
    return { ttlPeriod: ttlPeriod ?? 0, disabled: false, warning: null };
  }

  const failureReason = await disableHistoryTtl(client, peer);
  if (failureReason === null) {
    if (hasActiveTtl) {
      log(`Auto-exclusão do canal (ttlPeriod=${ttlPeriod}s) desativada automaticamente para evitar perda de dados.`);
    }
    return { ttlPeriod: 0, disabled: true, warning: null };
  }

  const warning = formatAutoDeleteWarning(ttlPeriod, failureReason);
  const reportedTtl = ttlPeriod ?? 0;
  log(warning);
  if (options.onAutoDeleteWarning) {
    options.onAutoDeleteWarning({ ttlPeriod: reportedTtl, message: warning });
  }
  return { ttlPeriod: reportedTtl, disabled: false, warning };
}

/** Read-only auto-delete state; never mutates channel settings. */
export interface AutoDeleteState {
  /** True when the channel has a positive auto-delete period. */
  readonly active: boolean;
  /** Observed period in seconds, or null when the read failed (unknown). */
  readonly ttlPeriod: number | null;
}

/**
 * Reads whether auto-delete is active without ever calling SetHistoryTTL. A transient
 * read failure yields `ttlPeriod: null` so the caller can fail closed for destructive flows.
 */
export async function inspectAutoDelete(
  client: TtlClient,
  peer: unknown,
  log: TtlLogger = () => {}
): Promise<AutoDeleteState> {
  const ttlPeriod = await readChannelTtlPeriod(client, peer, log);
  return { active: ttlPeriod !== null && ttlPeriod > 0, ttlPeriod };
}
