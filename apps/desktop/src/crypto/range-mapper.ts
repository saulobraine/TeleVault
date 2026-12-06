// Maps plaintext byte ranges to encrypted block ranges for HTTP Range / Random Access.

import { ENC_BLOCK_SIZE, PLAIN_BLOCK_SIZE, OVERHEAD, IV_SIZE } from './constants';
import { CryptoValidator } from './validator';
import type { PlainRangeMap, BlockDescriptor } from './types';

export class BlockRangeMapper {
  static encryptedSizeForPlain(plainSize: number): number {
    if (!Number.isSafeInteger(plainSize) || plainSize < 0) {
      throw new RangeError('plainSize deve ser inteiro >= 0');
    }
    if (plainSize === 0) return 0;
    const fullBlocks = Math.floor(plainSize / PLAIN_BLOCK_SIZE);
    const rem = plainSize % PLAIN_BLOCK_SIZE;
    return fullBlocks * ENC_BLOCK_SIZE + (rem > 0 ? rem + OVERHEAD : 0);
  }

  static plainToEncryptedOffset(plainOffset: number): number {
    if (!Number.isSafeInteger(plainOffset) || plainOffset < 0) {
      throw new RangeError('plainOffset deve ser inteiro >= 0');
    }
    const blockIndex = Math.floor(plainOffset / PLAIN_BLOCK_SIZE);
    const offsetInBlock = plainOffset % PLAIN_BLOCK_SIZE;
    return blockIndex * ENC_BLOCK_SIZE + IV_SIZE + offsetInBlock;
  }

  static mapPlainRange(start: number, end: number, totalPlainSize?: number): PlainRangeMap {
    BlockRangeMapper._assertRangeBounds(start, end);
    const effectiveEnd = BlockRangeMapper._resolveEffectiveEnd(start, end, totalPlainSize);
    if (effectiveEnd === null || effectiveEnd < start) {
      return { firstBlock: 0, lastBlock: -1, blocks: [] };
    }
    const firstBlock = Math.floor(start / PLAIN_BLOCK_SIZE);
    const lastBlock = Math.floor(effectiveEnd / PLAIN_BLOCK_SIZE);
    const blocks = BlockRangeMapper._buildBlockDescriptors({
      firstBlock,
      lastBlock,
      start,
      effectiveEnd,
      totalPlainSize,
    });
    return { firstBlock, lastBlock, blocks };
  }

  static _assertRangeBounds(start: number, end: number): void {
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new RangeError('start deve ser inteiro >= 0');
    }
    if (!Number.isSafeInteger(end) || end < 0) {
      throw new RangeError('end deve ser inteiro >= 0');
    }
  }

  static _resolveEffectiveEnd(start: number, end: number, totalPlainSize: number | undefined): number | null {
    if (totalPlainSize === undefined) return end;
    if (!Number.isSafeInteger(totalPlainSize) || totalPlainSize < 0) {
      throw new RangeError('totalPlainSize deve ser inteiro >= 0');
    }
    if (totalPlainSize === 0 || start >= totalPlainSize) return null;
    return Math.min(end, totalPlainSize - 1);
  }

  static _buildBlockDescriptors(ctx: {
    firstBlock: number;
    lastBlock: number;
    start: number;
    effectiveEnd: number;
    totalPlainSize?: number;
  }): BlockDescriptor[] {
    const totalBlocks = ctx.totalPlainSize !== undefined ? Math.ceil(ctx.totalPlainSize / PLAIN_BLOCK_SIZE) : null;
    const lastBlockRem = ctx.totalPlainSize !== undefined ? ctx.totalPlainSize % PLAIN_BLOCK_SIZE : 0;
    const blocks: BlockDescriptor[] = [];
    for (let b = ctx.firstBlock; b <= ctx.lastBlock; b++) {
      blocks.push(BlockRangeMapper._createDescriptor(b, ctx, totalBlocks, lastBlockRem));
    }
    return blocks;
  }

  static _createDescriptor(
    blockIndex: number,
    ctx: { firstBlock: number; lastBlock: number; start: number; effectiveEnd: number },
    totalBlocks: number | null,
    lastBlockRem: number
  ): BlockDescriptor {
    const blockPlainStart = blockIndex * PLAIN_BLOCK_SIZE;
    const sliceStart = blockIndex === ctx.firstBlock ? ctx.start - blockPlainStart : 0;
    const sliceEnd = blockIndex === ctx.lastBlock ? (ctx.effectiveEnd - blockPlainStart) + 1 : PLAIN_BLOCK_SIZE;
    const isPartialTail = totalBlocks !== null && blockIndex === totalBlocks - 1 && lastBlockRem > 0;
    return {
      blockIndex,
      encOffset: blockIndex * ENC_BLOCK_SIZE,
      encLength: isPartialTail ? lastBlockRem + OVERHEAD : ENC_BLOCK_SIZE,
      sliceStart,
      sliceEnd,
    };
  }
}