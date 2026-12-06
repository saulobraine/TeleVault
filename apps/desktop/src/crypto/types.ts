// Shared cryptographic types. Byte layouts and field names are frozen — do not change.

/** scrypt cost parameters. */
export interface ScryptParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** Loosely-typed scrypt parameters accepted from JSON/config. */
export interface ScryptParamsInput {
  readonly N?: number;
  readonly r?: number;
  readonly p?: number;
  readonly cost?: number;
  readonly blockSize?: number;
  readonly parallelization?: number;
  readonly maxmem?: number;
}

/** AES-256-GCM ciphertext envelope (base64 fields). */
export interface EncryptedEnvelope {
  readonly v?: number;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

/** Vault key-check verifier. */
export interface KeyCheck {
  readonly v: number;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

/** Sanitized vault metadata persisted in the index/config. */
export interface VaultMeta {
  readonly v: number;
  readonly salt: string;
  readonly scryptParams: ScryptParams;
  readonly keyCheck: KeyCheck;
  readonly updatedAt?: number;
}

/** Raw vault metadata awaiting validation. */
export interface VaultMetaValidated {
  readonly v: unknown;
  readonly salt: string;
  readonly scryptParams: ScryptParamsInput;
  readonly keyCheck: KeyCheckRaw;
  readonly updatedAt?: number;
}

/** Raw key-check fields read from untrusted input. */
export interface KeyCheckRaw {
  readonly v?: unknown;
  readonly iv?: unknown;
  readonly tag?: unknown;
  readonly ct?: unknown;
}

/** Raw block metadata read from untrusted input. */
export interface BlockMetaInput {
  readonly fileId?: unknown;
  readonly partIndex?: unknown;
  readonly blockIndex?: unknown;
}

/** Fields bound into a block's AAD. */
export interface BlockAadMeta {
  readonly fileId: string;
  readonly partIndex?: number;
  readonly blockIndex: number;
  /** Plaintext length bound into the AAD. Defaults to the block's own length when omitted. */
  readonly plainLen?: number;
}

/** Raw block descriptor describing a slice inside an encrypted block. */
export interface BlockDescriptor {
  readonly blockIndex: number;
  readonly encOffset: number;
  readonly encLength: number;
  readonly sliceStart: number;
  readonly sliceEnd: number;
}

/** Result of mapping a plaintext range to encrypted blocks. */
export interface PlainRangeMap {
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly blocks: readonly BlockDescriptor[];
}

export interface BlockEncryptorOptions {
  readonly fileKey: Buffer | Uint8Array;
  readonly fileId: string;
  readonly partIndex?: number;
}

export interface IndexSlices {
  readonly salt: Buffer;
  readonly iv: Buffer;
  readonly ct: Buffer;
  readonly tag: Buffer;
  readonly aad: Buffer;
}

/** Outer TVKEY1 key-file envelope. */
export interface OuterKeyPayload {
  readonly format?: unknown;
  readonly encrypted?: unknown;
  readonly masterKey?: unknown;
  readonly vault?: unknown;
  readonly kdf?: unknown;
  readonly cipher?: unknown;
}

/** Inner TVKEY1 key-file payload. */
export interface InnerKeyPayload {
  readonly masterKey?: unknown;
  readonly vault?: unknown;
}

export interface ImportedVaultKey {
  readonly masterKey: Buffer;
  readonly vault: VaultMeta | null;
  readonly encrypted: boolean;
}

/** Stream with attached encryptor for progress tracking. */
export interface BlockEncryptStream extends NodeJS.ReadableStream {
  readonly encryptor: BlockChunkEncryptor;
  readonly plainSize: number;
  readonly encSize: number;
  readonly blockCount: number;
}

import type { BlockChunkEncryptor } from './encryptor';