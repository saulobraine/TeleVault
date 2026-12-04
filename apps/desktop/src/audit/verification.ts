// Independent verification of hashes, HMACs, chain linkage, and Merkle proofs.

import { AuditEvent } from './event';
import { AuditHashPrimitives } from './hash-primitives';
import { MerkleTree } from './merkle-tree';
import type { AuditRingBuffer } from './ring-buffer';
import type { EventVerification, ProofStep, SealedEvent, VerifyAllResult } from './types';

/** Per-event integrity check shared by verifyEvent() and verifyAll(). */
export interface SingleCheck {
  readonly event: SealedEvent;
  readonly hashValid: boolean;
  readonly hmacValid: boolean;
  readonly chainValid: boolean;
  readonly merkleValid: boolean;
  readonly proof: readonly ProofStep[];
}

export function verifySingleAt(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  index: number,
  expectedPrev: string,
  rootHash: string
): SingleCheck {
  const event = ring.at(index);
  const expectedHash = AuditEvent.computeHash(event);
  const hashValid = AuditHashPrimitives.safeEqualHex(event.eventHash, expectedHash);
  const hmacValid = AuditHashPrimitives.safeEqualHex(
    event.hmac,
    AuditHashPrimitives.hmacSha256Hex(hmacKey, event.eventHash)
  );
  const chainValid = AuditHashPrimitives.safeEqualHex(event.prevHash, expectedPrev);
  const proof = merkleTree.getProof(index);
  const merkleValid = MerkleTree.verifyProof(event.eventHash, proof, rootHash);

  return { event, hashValid, hmacValid, chainValid, merkleValid, proof };
}

export function verifyEventId(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  anchorHash: string,
  id: number
): EventVerification {
  const idx = ring.findIndexById(id);
  if (idx === -1) {
    return { valid: false, id, found: false, reason: 'Evento não encontrado no buffer atual' };
  }

  const rootHash = merkleTree.rootHash;
  const expectedPrev = idx === 0 ? anchorHash : ring.at(idx - 1).eventHash;
  const check = verifySingleAt(ring, hmacKey, merkleTree, idx, expectedPrev, rootHash);
  const valid = check.hashValid && check.hmacValid && check.chainValid && check.merkleValid;

  return {
    valid,
    found: true,
    id: check.event.id,
    eventHash: check.event.eventHash,
    rootHash,
    hashValid: check.hashValid,
    hmacValid: check.hmacValid,
    chainValid: check.chainValid,
    merkleValid: check.merkleValid,
    proof: check.proof,
  };
}

function collectVerificationError(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  index: number,
  expectedPrev: string,
  rootHash: string,
  errors: Array<{ readonly id: number; readonly hashValid: boolean; readonly hmacValid: boolean; readonly chainValid: boolean; readonly merkleValid: boolean }>
): string {
  const check = verifySingleAt(ring, hmacKey, merkleTree, index, expectedPrev, rootHash);
  const allValid = check.hashValid && check.hmacValid && check.chainValid && check.merkleValid;
  if (!allValid) {
    errors.push({
      id: check.event.id,
      hashValid: check.hashValid,
      hmacValid: check.hmacValid,
      chainValid: check.chainValid,
      merkleValid: check.merkleValid,
    });
  }
  return check.event.eventHash;
}

export function verifyAllEvents(
  ring: AuditRingBuffer,
  hmacKey: Buffer,
  merkleTree: MerkleTree,
  anchorHash: string
): VerifyAllResult {
  const rootHash = merkleTree.rootHash;
  const errors: Array<{ readonly id: number; readonly hashValid: boolean; readonly hmacValid: boolean; readonly chainValid: boolean; readonly merkleValid: boolean }> = [];
  let expectedPrev = anchorHash;

  for (let i = 0; i < ring.size; i++) {
    expectedPrev = collectVerificationError(ring, hmacKey, merkleTree, i, expectedPrev, rootHash, errors);
  }

  return {
    valid: errors.length === 0,
    checked: ring.size,
    firstInvalidId: errors.length ? errors[0].id : null,
    rootHash,
    errors,
  };
}