// SHA-256 / HMAC-SHA256 primitives and Merkle leaf/node hashing.

import * as crypto from 'node:crypto';

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const HEX_PATTERN = /^[0-9a-f]+$/i;

export class AuditHashPrimitives {
  static sha256Hex(input: crypto.BinaryLike): string {
    return crypto.createHash('sha256').update(input).digest('hex');
  }

  static hmacSha256Hex(key: crypto.BinaryLike, hexDigest: string): string {
    return crypto.createHmac('sha256', key).update(Buffer.from(hexDigest, 'hex')).digest('hex');
  }

  static safeEqualHex(leftHex: unknown, rightHex: unknown): boolean {
    if (typeof leftHex !== 'string' || typeof rightHex !== 'string') return false;
    if (leftHex.length !== rightHex.length || leftHex.length === 0 || leftHex.length % 2 !== 0) return false;
    if (!HEX_PATTERN.test(leftHex) || !HEX_PATTERN.test(rightHex)) return false;

    const bufA = Buffer.from(leftHex, 'hex');
    const bufB = Buffer.from(rightHex, 'hex');
    if (bufA.length !== bufB.length) return false;

    return crypto.timingSafeEqual(bufA, bufB);
  }

  static hashLeaf(eventHashHex: string): Buffer {
    return crypto
      .createHash('sha256')
      .update(LEAF_PREFIX)
      .update(Buffer.from(eventHashHex, 'hex'))
      .digest();
  }

  static hashNode(leftBuf: Buffer, rightBuf: Buffer): Buffer {
    return crypto
      .createHash('sha256')
      .update(NODE_PREFIX)
      .update(leftBuf)
      .update(rightBuf)
      .digest();
  }
}