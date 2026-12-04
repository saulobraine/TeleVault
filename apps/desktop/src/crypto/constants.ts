// TeleVault cryptographic constants (native node:crypto, zero external dependencies).
// Blocks aligned to 1 MiB (1,048,576 B) for direct compatibility with MTProto upload.GetFile.

import type { ScryptParams } from './types';

export const ENC_BLOCK_SIZE = 1024 * 1024; // Exact 1,048,576 B per encrypted block
export const IV_SIZE = 12;
export const TAG_SIZE = 16;
export const OVERHEAD = IV_SIZE + TAG_SIZE; // 28 B
export const PLAIN_BLOCK_SIZE = ENC_BLOCK_SIZE - OVERHEAD; // 1,048,548 B max plaintext per block

export const KEY_SIZE = 32; // AES-256
export const SALT_SIZE = 32;
export const INDEX_MAGIC = Buffer.from('TVLT1', 'ascii');
export const INDEX_HEADER_MIN = INDEX_MAGIC.length + SALT_SIZE + IV_SIZE + TAG_SIZE; // 65 B
export const INDEX_HKDF_INFO = Buffer.from('televault:index:v1', 'utf8');
export const KEYCHECK_PLAINTEXT = Buffer.from('televault:keycheck:v1', 'utf8');
export const KEYCHECK_AAD = Buffer.from('televault:keycheck', 'utf8');
export const KEYEXPORT_AAD = Buffer.from('televault:keyexport:v1', 'utf8');
export const VAULT_KEY_FORMAT = 'TVKEY1';
export const MAX_KEY_PAYLOAD_BYTES = 1048576;

export const DEFAULT_SCRYPT_PARAMS: Readonly<ScryptParams> = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
});