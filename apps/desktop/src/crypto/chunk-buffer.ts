// Internal buffer for assembling 1 MiB plaintext blocks from arbitrary chunks.

import { PLAIN_BLOCK_SIZE } from './constants';
import { CryptoValidator } from './validator';

export class ChunkBuffer {
  private _chunks: Buffer[] = [];
  private _bufferedLen = 0;

  get length(): number {
    return this._bufferedLen;
  }

  push(buf: Buffer | Uint8Array): void {
    const b = CryptoValidator.toBuffer(buf, 'chunk');
    this._chunks.push(b);
    this._bufferedLen += b.length;
  }

  hasFullBlock(): boolean {
    return this._bufferedLen >= PLAIN_BLOCK_SIZE;
  }

  consumeFullBlock(): Buffer {
    const block = Buffer.allocUnsafe(PLAIN_BLOCK_SIZE);
    let written = 0;
    while (written < PLAIN_BLOCK_SIZE) {
      written += this._copyNextSlice(block, written);
    }
    this._bufferedLen -= PLAIN_BLOCK_SIZE;
    return block;
  }

  _copyNextSlice(target: Buffer, offset: number): number {
    const head = this._chunks[0];
    const need = PLAIN_BLOCK_SIZE - offset;
    if (head.length <= need) {
      head.copy(target, offset);
      this._chunks.shift();
      return head.length;
    }
    head.copy(target, offset, 0, need);
    this._chunks[0] = head.subarray(need);
    return need;
  }

  drainTail(): Buffer | null {
    if (this._bufferedLen === 0) {
      this._chunks.length = 0;
      return null;
    }
    const tail = this._chunks.length === 1
      ? this._chunks[0]
      : Buffer.concat(this._chunks, this._bufferedLen);
    this._chunks.length = 0;
    this._bufferedLen = 0;
    return tail;
  }
}