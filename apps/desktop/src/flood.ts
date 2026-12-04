'use strict';
// Telegram rate-limit error translator: FLOOD_WAIT_X / Bot API retry_after -> seconds.
// Pure, stateless.

function toNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function secondsFromText(value: unknown): number | null {
  const text = String(value ?? '');
  const match = text.match(/FLOOD_WAIT_?(\d+(?:\.\d+)?)/i) || text.match(/retry_after["']?\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (!match || !match[1]) return null;
  return Number(match[1]);
}

interface FloodLike {
  seconds?: unknown;
  retry_after?: unknown;
  retryAfter?: unknown;
  response?: { body?: { retry_after?: unknown }; statusCode?: unknown };
  errorMessage?: unknown;
  message?: unknown;
  code?: unknown;
}

/** Returns `retry_after` in seconds, or `null` when the error is not a rate limit. */
export function parseFloodWait(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as FloodLike;
  const direct = toNumber(e.seconds) ?? toNumber(e.retry_after) ?? toNumber(e.retryAfter) ?? toNumber(e.response?.body?.retry_after);
  if (direct !== null && direct >= 0) return direct;
  const fromText = secondsFromText(e.errorMessage ?? e.message);
  if (fromText !== null) return fromText;
  const code = e.code ?? e.response?.statusCode;
  if (code === 420 || code === 429 || code === '420' || code === '429') return 5;
  return null;
}

/** Standardized log line for a detected flood. */
export function floodLogMessage(chatId: string, seconds: number): string {
  return `FLOOD_WAIT ${seconds}s no chat ${chatId}; fila pausada por ${seconds}s + margem.`;
}
