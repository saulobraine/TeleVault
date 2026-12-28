import { loadRustCore } from '../native/rust-core';

let warnedEncrypt = false;
let warnedDecrypt = false;

export function isRustIndexShadowEnabled(): boolean {
  return process.env.TELEVAULT_RUST_CORE_INDEX_SHADOW === '1';
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, canonicalizeJson(record[key])]),
    );
  }
  return value;
}

export function areIndexJsonEquivalent(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeJson(left)) === JSON.stringify(canonicalizeJson(right));
}

/**
 * Diagnostic-only parity check. TypeScript remains authoritative; every error
 * is contained so a shadow failure cannot interrupt vault operations.
 */
export async function validateRustIndexEncryptionShadow(
  masterKey: Buffer | Uint8Array,
  jsonText: string,
  typescriptPayload: Buffer,
  decryptWithTypeScript: (payload: Buffer) => Promise<unknown>,
  warn?: (message: string) => void,
): Promise<void> {
  if (!isRustIndexShadowEnabled()) return;

  const key = Buffer.from(masterKey);
  let jsonBytes: Buffer | undefined;
  let typescriptOpenedByRust: Buffer | undefined;
  try {
    const rust = loadRustCore();
    jsonBytes = Buffer.from(jsonText, 'utf8');
    const rustPayload = await rust.encryptIndexPayload(key, jsonBytes);
    const rustOpenedByTypeScript = await decryptWithTypeScript(Buffer.from(rustPayload));
    if (!areIndexJsonEquivalent(JSON.parse(jsonText), rustOpenedByTypeScript)) {
      throw new Error('Rust-produced index differs after TypeScript decryption');
    }

    typescriptOpenedByRust = await rust.decryptIndexPayload(key, Buffer.from(typescriptPayload));
    const parsedRustOutput = JSON.parse(typescriptOpenedByRust.toString('utf8')) as unknown;
    if (!areIndexJsonEquivalent(JSON.parse(jsonText), parsedRustOutput)) {
      throw new Error('TypeScript-produced index differs after Rust decryption');
    }
  } catch {
    if (!warnedEncrypt) {
      warnedEncrypt = true;
      warn?.('[TeleVault] Rust index shadow parity check failed during encryption.');
    }
  } finally {
    key.fill(0);
    jsonBytes?.fill(0);
    typescriptOpenedByRust?.fill(0);
  }
}

export async function validateRustIndexDecryptionShadow(
  masterKey: Buffer | Uint8Array,
  typescriptResult: unknown,
  encryptedPayload: Buffer,
  warn?: (message: string) => void,
): Promise<void> {
  if (!isRustIndexShadowEnabled()) return;

  const key = Buffer.from(masterKey);
  let rustPlaintext: Buffer | undefined;
  try {
    const rust = loadRustCore();
    rustPlaintext = await rust.decryptIndexPayload(key, Buffer.from(encryptedPayload));
    const rustResult = JSON.parse(rustPlaintext.toString('utf8')) as unknown;
    if (!areIndexJsonEquivalent(typescriptResult, rustResult)) {
      throw new Error('Rust-decrypted index differs from TypeScript result');
    }
  } catch {
    if (!warnedDecrypt) {
      warnedDecrypt = true;
      warn?.('[TeleVault] Rust index shadow parity check failed during decryption.');
    }
  } finally {
    key.fill(0);
    rustPlaintext?.fill(0);
  }
}
