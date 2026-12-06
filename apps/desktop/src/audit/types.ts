// Shared type definitions for the cryptographic audit log.

import type { BinaryLike } from 'node:crypto';

/** Free-form audit metadata bag. */
export type AuditMetadata = Record<string, unknown>;

/** A fully sealed (hashed + HMAC-signed) audit event. */
export interface SealedEvent {
  readonly id: number;
  readonly timestamp: string;
  readonly level: string;
  readonly category: string;
  readonly message: string;
  readonly metadata: AuditMetadata;
  readonly prevHash: string;
  readonly eventHash: string;
  readonly hmac: string;
}

/** Input accepted when sealing an event. */
export interface SealedInput {
  readonly id: number;
  readonly timestamp: string;
  readonly level: string;
  readonly category: string;
  readonly message: string;
  readonly metadata: unknown;
  readonly prevHash: string;
  readonly hmacKey: BinaryLike;
}

/** Minimal event shape used to compute hashes. */
export interface BaseEventInput {
  readonly id: number;
  readonly timestamp: string;
  readonly level: string;
  readonly category: string;
  readonly message: string;
  readonly metadata: unknown;
  readonly prevHash: string;
}

/** Raw filter accepted by list(). */
export interface AuditFilterInput {
  readonly level?: unknown;
  readonly category?: unknown;
  readonly search?: unknown;
}

/** Normalized filter used for matching. */
export interface NormalizedFilter {
  readonly level: string | null;
  readonly category: string | null;
  readonly search: string | null;
}

/** One step of a Merkle inclusion proof. */
export interface ProofStep {
  readonly position: 'left' | 'right';
  readonly hash: string;
}

/** Aggregated counters for a ring buffer. */
export interface AuditCounts {
  readonly total: number;
  readonly ok: number;
  readonly info: number;
  readonly warn: number;
  readonly err: number;
}

/** Result of verifyEvent(). */
export interface EventVerification {
  readonly valid: boolean;
  readonly found: boolean;
  readonly id: number;
  readonly reason?: string;
  readonly eventHash?: string;
  readonly rootHash?: string;
  readonly hashValid?: boolean;
  readonly hmacValid?: boolean;
  readonly chainValid?: boolean;
  readonly merkleValid?: boolean;
  readonly proof?: readonly ProofStep[];
  readonly checkedAt?: number;
}

/** Result of verifyAll(). */
export interface VerifyAllResult {
  readonly valid: boolean;
  readonly checked: number;
  readonly firstInvalidId: number | null;
  readonly rootHash: string;
  readonly errors: readonly {
    readonly id: number;
    readonly hashValid: boolean;
    readonly hmacValid: boolean;
    readonly chainValid: boolean;
    readonly merkleValid: boolean;
  }[];
  readonly checkedAt?: number;
}

/** CryptoAuditor construction options. */
export interface CryptoAuditorOptions {
  readonly maxEvents?: number;
  readonly hmacKey?: Buffer | Uint8Array;
  readonly sessionId?: string;
}

/** Aggregated audit session metrics. */
export interface AuditStats {
  readonly total: number;
  readonly retained: number;
  readonly capacity: number;
  readonly ok: number;
  readonly info: number;
  readonly warn: number;
  readonly err: number;
  readonly rootHash: string;
  readonly lastEventId: number | null;
  readonly sessionId: string;
}