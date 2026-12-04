'use strict';
// Pure helpers shared by the Engine facade and its collaborators.

const DECRYPT_ERROR_RE = /unable to authenticate data|unsupported state|bad decrypt|auth(?:entication)?\s*tag|decifr|decrypt|chave incompat|payload de índice truncado|cabeçalho de índice inválido/i;

/** Normalizes a user-supplied phone number into E.164 (+DDD...). */
export function normalizePhone(raw: unknown): string {
  const s = String(raw || '').trim();
  const hasPlus = s.startsWith('+') || s.startsWith('00');
  let digits = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) digits = digits.slice(2);
  if (!hasPlus) {
    digits = digits.replace(/^0+/, '');
    if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  }
  if (digits.startsWith('55')) {
    digits = `55${digits.slice(2).replace(/^0+/, '')}`;
    const rest = digits.slice(2);
    if (rest.length !== 10 && rest.length !== 11) {
      throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
    }
  }
  if (digits.length < 8) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  return `+${digits}`;
}

/** Races a promise against a timeout. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('tempo esgotado')), ms))]);
}

/** True when an error indicates a decryption/key mismatch failure. */
export function isDecryptError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || '');
  if (code === 'ERR_OSSL_EVP_BAD_DECRYPT' || code === 'DECRYPT_FAILED' || code.startsWith('ERR_CRYPTO_')) return true;
  return DECRYPT_ERROR_RE.test(String(e.message || ''));
}