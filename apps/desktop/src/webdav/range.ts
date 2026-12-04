// HTTP Range header parsing.
import type { RangeInfo } from './types';

export function parseByteRange(rangeHeader: string | undefined, size: number): RangeInfo | { invalid: true } {
  if (!rangeHeader || size <= 0) return { start: 0, end: size - 1, status: 200 };
  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!match) return { start: 0, end: size - 1, status: 200 };
  let start = 0;
  let end = size - 1;
  if (match[1] === '') {
    start = Math.max(size - Number(match[2]), 0);
  }
  if (match[1] !== '') {
    start = Number(match[1]);
    if (match[2] !== '') end = Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return { invalid: true };
  return { start, end, status: 206 };
}