'use strict';
// SmallFilePacker: batches many small files into ONE TVPK1 container so they
// upload/read as a single Telegram document instead of one message per file.
//
// Container layout (little-endian), defined by this module:
//
//   offset  size  field
//   0       5     magic      = 'TVPK1' (ASCII)
//   5       1     version    = 1 (u8)
//   6       4     entryCount = number of entries (u32 LE)
//   --- header (10 bytes total) ---
//   header  22+n  entry descriptor, repeated `entryCount` times:
//                  nameLen (u16 LE) + name (utf8, nameLen bytes)
//                  + offset (u64 LE, bytes from payload start)
//                  + length (u64 LE)
//                  + crc32  (u32 LE of the entry bytes)
//   ...     rest  payload: every entry's bytes concatenated in insertion order
//
// Callers slice entries with: payload.subarray(offset, offset + length).
export const SMALL_FILE_THRESHOLD = 256 * 1024;
export const PACK_MAX_BYTES = 4 * 1024 * 1024;
export const PACK_WINDOW_MS = 5000;

const MAGIC = 'TVPK1';
const VERSION = 1;
const HEADER_SIZE = MAGIC.length + 1 + 4;
const ENTRY_FIXED_BYTES = 2 + 8 + 8 + 4;

export interface PackedEntry {
  name: string;
  offset: number;
  length: number;
  crc32: number;
}

export interface PackBatch {
  /** Finished TVPK1 container, ready to upload as one file. */
  buffer: Buffer;
  entries: PackedEntry[];
}

export interface ParsedContainer {
  entries: PackedEntry[];
  payload: Buffer;
}

export interface SmallFilePackerOptions {
  /** Called with each finished batch (size or window trigger). */
  onFlush: (batch: PackBatch) => void;
  /** Container soft cap; a crossing add triggers a flush. Default {@link PACK_MAX_BYTES}. */
  maxBytes?: number;
  /** Window from the first pending add before a time flush (ms). Default {@link PACK_WINDOW_MS}. */
  windowMs?: number;
  /** Injetável para testes determinísticos. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

let crcTable: Uint32Array | null = null;

function ensureCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** Standard CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320). */
export function crc32Of(data: Buffer): number {
  const table = ensureCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function entryHeaderSize(entry: PackedEntry): number {
  return ENTRY_FIXED_BYTES + Buffer.byteLength(entry.name, 'utf8');
}

function buildContainer(entries: PackedEntry[], chunks: Buffer[]): Buffer {
  const payloadLength = entries.reduce((sum, entry) => sum + entry.length, 0);
  const payloadStart = entries.reduce((sum, entry) => sum + entryHeaderSize(entry), HEADER_SIZE);
  const out = Buffer.allocUnsafe(payloadStart + payloadLength);
  out.write(MAGIC, 0, 'ascii');
  out.writeUInt8(VERSION, MAGIC.length);
  out.writeUInt32LE(entries.length, MAGIC.length + 1);
  let cursor = HEADER_SIZE;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    out.writeUInt16LE(name.length, cursor);
    name.copy(out, cursor + 2);
    out.writeBigUInt64LE(BigInt(entry.offset), cursor + 2 + name.length);
    out.writeBigUInt64LE(BigInt(entry.length), cursor + 2 + name.length + 8);
    out.writeUInt32LE(entry.crc32, cursor + 2 + name.length + 16);
    cursor += entryHeaderSize(entry);
  }
  let at = payloadStart;
  for (const chunk of chunks) {
    chunk.copy(out, at);
    at += chunk.length;
  }
  return out;
}

function readEntryHeader(buffer: Buffer, cursor: number, out: PackedEntry[]): number {
  if (cursor + 2 > buffer.length) throw new Error('Container TVPK1 truncado (nome da entrada)');
  const nameLen = buffer.readUInt16LE(cursor);
  const nameStart = cursor + 2;
  const nameEnd = nameStart + nameLen;
  if (nameEnd + ENTRY_FIXED_BYTES - 2 > buffer.length) throw new Error('Container TVPK1 truncado (entrada)');
  const name = buffer.toString('utf8', nameStart, nameEnd);
  const offset = Number(buffer.readBigUInt64LE(nameEnd));
  const length = Number(buffer.readBigUInt64LE(nameEnd + 8));
  const crc32 = buffer.readUInt32LE(nameEnd + 16);
  out.push({ name, offset, length, crc32 });
  return nameEnd + ENTRY_FIXED_BYTES - 2;
}

function verifyEntry(payload: Buffer, entry: PackedEntry): void {
  if (entry.offset + entry.length > payload.length) throw new Error(`Entrada "${entry.name}" fora do payload`);
  const slice = payload.subarray(entry.offset, entry.offset + entry.length);
  if (crc32Of(slice) !== entry.crc32) throw new Error(`CRC32 inválido na entrada "${entry.name}"`);
}

/**
 * Accumulates small files and emits {@link PackBatch} containers, either when
 * the accumulated bytes reach `maxBytes` or when the time window from the first
 * pending add expires. Both triggers deliver through `onFlush`.
 */
export class SmallFilePacker {
  private readonly _maxBytes: number;
  private readonly _windowMs: number;
  private readonly _onFlush: (batch: PackBatch) => void;
  private readonly _setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly _clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private _chunks: Buffer[] = [];
  private _entries: PackedEntry[] = [];
  private _payloadLength = 0;
  private _timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SmallFilePackerOptions) {
    this._maxBytes = options.maxBytes ?? PACK_MAX_BYTES;
    this._windowMs = options.windowMs ?? PACK_WINDOW_MS;
    this._onFlush = options.onFlush;
    this._setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  /** Accumulates one file; returns its entry (offset relative to payload start). */
  add(name: string, data: Buffer): PackedEntry {
    if (data.length > this._maxBytes) {
      throw new Error(`Entrada "${name}" excede o máximo de ${this._maxBytes} bytes do pacote`);
    }
    const entry: PackedEntry = { name, offset: this._payloadLength, length: data.length, crc32: crc32Of(data) };
    this._entries.push(entry);
    this._chunks.push(data);
    this._payloadLength += data.length;
    if (this._payloadLength >= this._maxBytes) {
      this._emit();
      return entry;
    }
    this._scheduleWindow();
    return entry;
  }

  /** Builds and resets the current container; `null` when nothing is pending. */
  flush(): PackBatch | null {
    if (this._entries.length === 0) return null;
    const entries = this._entries;
    const buffer = buildContainer(entries, this._chunks);
    this._entries = [];
    this._chunks = [];
    this._payloadLength = 0;
    this._clearWindow();
    return { buffer, entries };
  }

  pendingBytes(): number {
    return this._payloadLength;
  }

  private _emit(): void {
    const batch = this.flush();
    if (batch) this._onFlush(batch);
  }

  private _scheduleWindow(): void {
    if (this._timer !== null) return;
    this._timer = this._setTimer(() => this._emit(), this._windowMs);
  }

  private _clearWindow(): void {
    if (this._timer === null) return;
    this._clearTimer(this._timer);
    this._timer = null;
  }

  /** Validates magic/version and every entry CRC; returns entries + payload view. */
  static parseContainer(buffer: Buffer): ParsedContainer {
    if (buffer.length < HEADER_SIZE) throw new Error('Container TVPK1 truncado');
    if (buffer.toString('ascii', 0, MAGIC.length) !== MAGIC) throw new Error('Magic TVPK1 inválido');
    const version = buffer.readUInt8(MAGIC.length);
    if (version !== VERSION) throw new Error(`Versão TVPK1 não suportada: ${version}`);
    const entryCount = buffer.readUInt32LE(MAGIC.length + 1);
    let cursor = HEADER_SIZE;
    const entries: PackedEntry[] = [];
    for (let i = 0; i < entryCount; i += 1) cursor = readEntryHeader(buffer, cursor, entries);
    const payload = buffer.subarray(cursor);
    for (const entry of entries) verifyEntry(payload, entry);
    return { entries, payload };
  }
}