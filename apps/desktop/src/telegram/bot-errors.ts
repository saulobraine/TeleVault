'use strict';

/** Telegram errors that prove a bot credential or its authorization is permanently unusable. */
const PERMANENT_BOT_AUTH_ERROR = /(?:BOT_TOKEN_INVALID|ACCESS_TOKEN_INVALID|AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION[ _-]?REVOKED|SESSION[ _-]?EXPIRED|USER[ _-]?DEACTIVATED(?:[ _-]?BAN)?|PHONE[ _-]?NUMBER[ _-]?BANNED)/i;

/** Network errors, timeouts, rate limits and HTTP 5xx are deliberately transient. */
export function getFloodWaitSeconds(error: unknown): number {
  const record = error as { seconds?: unknown; code?: unknown; errorMessage?: unknown; message?: unknown } | null;
  const explicit = Number(record?.seconds);
  if (Number.isFinite(explicit) && explicit > 0) return Math.ceil(explicit);
  const errorMessage = String(record?.errorMessage ?? '');
  const message = String(record?.message ?? '');
  const match = errorMessage.match(/FLOOD_WAIT[_ ](\d+)/i)
    ?? message.match(/FLOOD_WAIT[_ ](\d+)/i);
  if (match) return Math.max(1, Number(match[1]) || 1);
  return String(record?.code ?? '') === '420' ? 1 : 0;
}

export function isPermanentBotAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; errorMessage?: unknown; message?: unknown; status?: unknown; statusCode?: unknown };
  const text = [record.errorMessage, record.code, record.message]
    .filter((value) => value !== undefined && value !== null)
    .map(String)
    .join(' ');
  if (Number(record.status ?? record.statusCode) >= 500) return false;
  if (/FLOOD_WAIT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ABORT_ERR|CANCEL/i.test(text)) return false;
  return PERMANENT_BOT_AUTH_ERROR.test(text);
}
