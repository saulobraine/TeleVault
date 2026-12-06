// Fixed limits, hash seeds, and enumerations for the cryptographic audit log.

export const DEFAULT_MAX_EVENTS = 2000;
export const GENESIS_HASH = '0'.repeat(64);
export const EMPTY_ROOT_HASH = '0'.repeat(64);

export const VALID_LEVELS = Object.freeze(['OK', 'INFO', 'WARN', 'ERR'] as const);
export const VALID_CATEGORIES = Object.freeze([
  'CRYPTO',
  'MTPROTO',
  'MERKLE',
  'WIN_FSP',
  'KEY_DERIVATION',
] as const);

export const METADATA_KEYS = Object.freeze([
  'algorithm',
  'cipher',
  'chunkId',
  'chunkSize',
  'sha256',
  'nonce',
  'mac',
  'channel',
] as const);

export type ValidLevel = (typeof VALID_LEVELS)[number];
export type ValidCategory = (typeof VALID_CATEGORIES)[number];
export type MetadataKey = (typeof METADATA_KEYS)[number];