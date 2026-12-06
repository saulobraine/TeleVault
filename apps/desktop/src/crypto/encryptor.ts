// Streaming block encryptor: buffers input and emits fixed 1 MiB encrypted blocks.
import { Transform } from 'node:stream';
import { CryptoValidator } from './validator';
import { BlockCipher } from './block-cipher';
import { ChunkBuffer } from './chunk-buffer';
import type { BlockEncryptorOptions } from './types';

/** A Node Transform that also exposes the underlying encryptor and stats. */
export interface EncryptStream extends InstanceType<typeof Transform> {
  encryptor: BlockChunkEncryptor;
  readonly plainSize: number;
  readonly encSize: number;
  readonly blockCount: number;
}

export class BlockChunkEncryptor {
  readonly fileKey: Buffer;
  readonly fileId: string;
  readonly partIndex: number;
  blockIndex: number;
  plainSize: number;
  encSize: number;
  private _buffer: ChunkBuffer;
  private _flushed: boolean;

  constructor({ fileKey, fileId, partIndex = 0 }: BlockEncryptorOptions) {
    this.fileKey = CryptoValidator.assertKey32(fileKey, 'fileKey');
    this.fileId = CryptoValidator.assertFileId(fileId);
    this.partIndex = CryptoValidator.assertUint32(partIndex, 'partIndex');
    this.blockIndex = 0;
    this.plainSize = 0;
    this.encSize = 0;
    this._buffer = new ChunkBuffer();
    this._flushed = false;
  }

  get blockCount(): number {
    return this.blockIndex;
  }

  _encryptNext(plainBlock: Buffer): Buffer {
    const encBlock = BlockCipher.encryptBlock(this.fileKey, plainBlock, {
      fileId: this.fileId,
      partIndex: this.partIndex,
      blockIndex: this.blockIndex,
      plainLen: plainBlock.length,
    });
    this.blockIndex += 1;
    this.encSize += encBlock.length;
    return encBlock;
  }

  push(chunk: unknown): Buffer[] {
    if (this._flushed) {
      throw new Error('ChunkEncryptor já foi finalizado com flush()');
    }
    const buf = CryptoValidator.toBuffer(chunk, 'chunk');
    if (buf.length === 0) return [];

    this._buffer.push(buf);
    this.plainSize += buf.length;

    const out: Buffer[] = [];
    while (this._buffer.hasFullBlock()) {
      out.push(this._encryptNext(this._buffer.consumeFullBlock()));
    }
    return out;
  }

  flush(): Buffer[] {
    if (this._flushed) return [];
    this._flushed = true;

    const tail = this._buffer.drainTail();
    if (!tail) return [];

    return [this._encryptNext(tail)];
  }

  stats(): { fileId: string; partIndex: number; blockCount: number; plainSize: number; encSize: number } {
    return {
      fileId: this.fileId,
      partIndex: this.partIndex,
      blockCount: this.blockIndex,
      plainSize: this.plainSize,
      encSize: this.encSize,
    };
  }

  static createEncryptStream(opts: BlockEncryptorOptions): EncryptStream {
    const encryptor = new BlockChunkEncryptor(opts);
    const stream = new Transform({
      transform(chunk, _encoding, callback) {
        BlockChunkEncryptor._pushToStream(stream, () => encryptor.push(chunk), callback);
      },
      flush(callback) {
        BlockChunkEncryptor._pushToStream(stream, () => encryptor.flush(), callback);
      },
    }) as EncryptStream;

    stream.encryptor = encryptor;
    Object.defineProperties(stream, {
      plainSize: { get: () => encryptor.plainSize },
      encSize: { get: () => encryptor.encSize },
      blockCount: { get: () => encryptor.blockIndex },
    });
    return stream;
  }

  static _pushToStream(stream: InstanceType<typeof Transform>, produceBlocks: () => Buffer[], callback: (error?: Error | null) => void): void {
    try {
      const blocks = produceBlocks();
      for (const block of blocks) stream.push(block);
      callback();
    } catch (err) {
      callback(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

// Semantic English functions & compatibility aliases
export const ChunkEncryptor = BlockChunkEncryptor;
export const createBlockEncryptStream = BlockChunkEncryptor.createEncryptStream;