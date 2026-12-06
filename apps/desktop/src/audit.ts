// TeleVault Cryptographic Audit Log (native node:crypto, zero external dependencies).
// Bounded ring buffer with HMAC-SHA256 chaining and Merkle tree for forensic integrity verification.
// Barrel export for all audit modules.

// Constants
import {
  DEFAULT_MAX_EVENTS,
  GENESIS_HASH,
  EMPTY_ROOT_HASH,
  VALID_LEVELS,
  VALID_CATEGORIES,
  METADATA_KEYS,
} from './audit/constants';

export {
  DEFAULT_MAX_EVENTS,
  GENESIS_HASH,
  EMPTY_ROOT_HASH,
  VALID_LEVELS,
  VALID_CATEGORIES,
  METADATA_KEYS,
  type ValidLevel,
  type ValidCategory,
  type MetadataKey,
} from './audit/constants';

// Types
export type {
  AuditMetadata,
  SealedEvent,
  SealedInput,
  BaseEventInput,
  AuditFilterInput,
  NormalizedFilter,
  ProofStep,
  AuditCounts,
  EventVerification,
  VerifyAllResult,
  CryptoAuditorOptions,
  AuditStats,
} from './audit/types';

// Classes
export { AuditHashPrimitives } from './audit/hash-primitives';
export { MerkleTree } from './audit/merkle-tree';
export { AuditRingBuffer } from './audit/ring-buffer';
export { AuditEvent } from './audit/event';
export { CryptoAuditor } from './audit/auditor';

// Verification functions
export {
  verifySingleAt,
  verifyEventId,
  verifyAllEvents,
  type SingleCheck,
} from './audit/verification';

// High-level facade (AuditLog = CryptoAuditor alias)
import { CryptoAuditor } from './audit/auditor';
export const AuditLog = CryptoAuditor;

// Compatibility aliases
export const AUDIT_DEFAULTS = {
  DEFAULT_MAX_EVENTS,
  GENESIS_HASH,
  EMPTY_ROOT_HASH,
  VALID_LEVELS,
  VALID_CATEGORIES,
  METADATA_KEYS,
} as const;