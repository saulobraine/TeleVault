import { loadRustCore, type RustCoreBindings } from '../native/rust-core';
import { areIndexJsonEquivalent } from './index-shadow';
import type { IndexJson } from '../index-store';

let warnedRustRead = false;

export function isRustIndexReadEnabled(): boolean {
  return process.env.TELEVAULT_RUST_CORE_INDEX_READ === '1';
}

type RustCoreLoader = () => RustCoreBindings;

/**
 * Experimental dual-read path. Rust is considered only when explicitly opted
 * in; TypeScript independently verifies the decoded value before Rust output
 * can be returned. Any native failure or mismatch falls back to TypeScript.
 */
export async function decryptIndexPayloadWithRustRead(
  masterKey: Buffer | Uint8Array,
  encryptedPayload: Buffer,
  decryptWithTypeScript: () => Promise<IndexJson>,
  loadRust: RustCoreLoader = loadRustCore,
  warn?: (message: string) => void,
): Promise<IndexJson> {
  if (!isRustIndexReadEnabled()) return decryptWithTypeScript();

  const key = Buffer.from(masterKey);
  const payload = Buffer.from(encryptedPayload);
  let rustPlaintext: Buffer | undefined;
  let rustResult: IndexJson;

  try {
    try {
      const rust = loadRust();
      rustPlaintext = await rust.decryptIndexPayload(key, payload);
      rustResult = JSON.parse(rustPlaintext.toString('utf8')) as IndexJson;
    } catch {
      if (!warnedRustRead) {
        warnedRustRead = true;
        warn?.('[TeleVault] Rust index read failed; using the TypeScript reader.');
      }
      return await decryptWithTypeScript();
    }

    // TypeScript remains the independent compatibility and integrity oracle.
    const typescriptResult = await decryptWithTypeScript();
    if (!areIndexJsonEquivalent(rustResult, typescriptResult)) {
      if (!warnedRustRead) {
        warnedRustRead = true;
        warn?.('[TeleVault] Rust index read differs; using the TypeScript reader.');
      }
      return typescriptResult;
    }
    return rustResult;
  } finally {
    key.fill(0);
    payload.fill(0);
    rustPlaintext?.fill(0);
  }
}
