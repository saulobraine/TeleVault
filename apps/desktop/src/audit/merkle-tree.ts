// Merkle tree built over sealed event hashes, with inclusion proofs.

import { EMPTY_ROOT_HASH } from './constants';
import { AuditHashPrimitives } from './hash-primitives';
import type { ProofStep } from './types';

export class MerkleTree {
  private readonly _levels: readonly Buffer[][];

  constructor(levels: readonly Buffer[][]) {
    this._levels = levels;
  }

  static empty(): MerkleTree {
    return new MerkleTree([]);
  }

  static fromHashes(eventHashes: readonly string[]): MerkleTree {
    if (!eventHashes.length) return MerkleTree.empty();

    const leaves = eventHashes.map((hash) => AuditHashPrimitives.hashLeaf(hash));
    return new MerkleTree(MerkleTree._buildAllLevels(leaves));
  }

  private static _buildAllLevels(leaves: readonly Buffer[]): readonly Buffer[][] {
    const levels: Buffer[][] = [Array.from(leaves)];
    let current = Array.from(leaves);
    while (current.length > 1) {
      current = MerkleTree._buildNextLevel(current);
      levels.push(current);
    }
    return levels;
  }

  private static _buildNextLevel(level: readonly Buffer[]): Buffer[] {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(MerkleTree._hashPair(level, i));
    }
    return next;
  }

  private static _hashPair(level: readonly Buffer[], index: number): Buffer {
    const left = level[index];
    const right = index + 1 < level.length ? level[index + 1] : left;
    return AuditHashPrimitives.hashNode(left, right);
  }

  private static _createProofStep(nodes: readonly Buffer[], index: number): ProofStep {
    const isRight = index % 2 === 1;
    const siblingIdx = isRight ? index - 1 : index + 1;
    const sibling = siblingIdx < nodes.length ? nodes[siblingIdx] : nodes[index];
    return {
      position: isRight ? 'left' : 'right',
      hash: sibling.toString('hex'),
    };
  }

  private static _applyProofStep(current: Buffer | null, step: unknown): Buffer | null {
    if (!current || !step || typeof step !== 'object') return null;
    const { hash, position } = step as { hash?: unknown; position?: unknown };
    if (typeof hash !== 'string') return null;

    const sibling = Buffer.from(hash, 'hex');
    if (sibling.length !== 32) return null;

    return position === 'left'
      ? AuditHashPrimitives.hashNode(sibling, current)
      : AuditHashPrimitives.hashNode(current, sibling);
  }

  static verifyProof(eventHashHex: string, proof: readonly unknown[], expectedRootHex: string): boolean {
    if (!expectedRootHex || expectedRootHex === EMPTY_ROOT_HASH) return false;

    const initial = AuditHashPrimitives.hashLeaf(eventHashHex);
    const root = proof.reduce<Buffer | null>(
      (acc, step) => MerkleTree._applyProofStep(acc, step),
      initial
    );
    if (!root) return false;

    return AuditHashPrimitives.safeEqualHex(root.toString('hex'), expectedRootHex);
  }

  get rootHash(): string {
    if (!this._levels.length) return EMPTY_ROOT_HASH;
    return this._levels[this._levels.length - 1][0].toString('hex');
  }

  getProof(index: number): ProofStep[] {
    if (!this._levels.length || index < 0 || index >= this._levels[0].length) return [];

    const proof: ProofStep[] = [];
    let idx = index;
    for (let lvl = 0; lvl < this._levels.length - 1; lvl++) {
      proof.push(MerkleTree._createProofStep(this._levels[lvl], idx));
      idx = Math.floor(idx / 2);
    }
    return proof;
  }
}