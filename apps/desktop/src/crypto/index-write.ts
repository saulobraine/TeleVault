import { loadRustCore, type RustCoreBindings } from '../native/rust-core';
import { areIndexJsonEquivalent } from './index-shadow';

let warnedRustWrite = false;

export function isRustIndexWriteEnabled(): boolean {
  return process.env.TELEVAULT_RUST_CORE_INDEX_WRITE === '1';
}

type RustCoreLoader = () => RustCoreBindings;

/**
 * Experimental candidate writer. TypeScript always creates the fallback
 * payload; Rust output is selected only after both implementations open the
 * opposite implementation's envelope and agree on the semantic JSON.
 */
export async function encryptIndexPayloadWithRustWrite(
  masterKey: Buffer | Uint8Array,
  jsonObj: unknown,
  encryptWithTypeScript: () => Promise<Buffer>,
  decryptWithTypeScript: (payload: Buffer) => Promise<unknown>,
  loadRust: RustCoreLoader = loadRustCore,
  warn?: (message: string) => void,
): Promise<Buffer> {
  const typescriptPayload = await encryptWithTypeScript();
  if (!isRustIndexWriteEnabled()) return typescriptPayload;

  const key = Buffer.from(masterKey);
  const jsonText = JSON.stringify(jsonObj);
  if (typeof jsonText !== 'string') {
    key.fill(0);
    return typescriptPayload;
  }

  const jsonBytes = Buffer.from(jsonText, 'utf8');
  let rustPayload: Buffer | undefined;
  let typescriptPayloadForRust: Buffer | undefined;
  let typescriptOpenedByRust: Buffer | undefined;

  try {
    const rust = loadRust();
    rustPayload = await rust.encryptIndexPayload(key, jsonBytes);

    const rustOpenedByTypeScript = await decryptWithTypeScript(rustPayload);
    if (!areIndexJsonEquivalent(jsonObj, rustOpenedByTypeScript)) {
      throw new Error('TypeScript could not verify the Rust-produced index');
    }

    typescriptPayloadForRust = Buffer.from(typescriptPayload);
    typescriptOpenedByRust = await rust.decryptIndexPayload(key, typescriptPayloadForRust);
    const parsedTypescriptByRust = JSON.parse(typescriptOpenedByRust.toString('utf8')) as unknown;
    if (!areIndexJsonEquivalent(jsonObj, parsedTypescriptByRust)) {
      throw new Error('Rust could not verify the TypeScript-produced index');
    }

    return rustPayload;
  } catch {
    if (!warnedRustWrite) {
      warnedRustWrite = true;
      warn?.('[TeleVault] Rust index write validation failed; using the TypeScript writer.');
    }
    return typescriptPayload;
  } finally {
    key.fill(0);
    jsonBytes.fill(0);
    typescriptPayloadForRust?.fill(0);
    typescriptOpenedByRust?.fill(0);
  }
}
