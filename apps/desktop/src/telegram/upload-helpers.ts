'use strict';

import crypto = require('node:crypto');
import { readBigIntFromBuffer } from 'telegram/Helpers';
import type { UploadCtx } from './protocol';

export const SLOW_PART_MS = 1000;
export const PART_SEND_TIMEOUT_MS = 45_000;

export interface PartTimeoutError extends Error {
  code: string;
  isPartTimeout: boolean;
}

export function partLabel(req: unknown): string {
  const r = req as { filePart?: unknown; fileTotalParts?: unknown } | null;
  const part = r && typeof r.filePart === 'number' ? String(r.filePart) : '?';
  const total = r && typeof r.fileTotalParts === 'number' ? `/${r.fileTotalParts}` : '';
  return `${part}${total}`;
}

export function deriveDeterministicFileId(
  prefixSha256: string,
  name: string,
  size: number,
  partSize: number,
): UploadCtx['fileId'] {
  const digest = crypto.createHash('sha256').update(`${prefixSha256}|${name}|${size}|${partSize}`, 'utf8').digest().subarray(0, 8);
  digest[7] = digest[7] & 0x7f;
  return readBigIntFromBuffer(digest, true, true);
}

export function sendPartWithTimeout(
  sender: { send: (req: unknown) => Promise<unknown> },
  partReq: unknown,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`ETIMEDOUT: timeout ao enviar parte (${timeoutMs}ms)`) as PartTimeoutError;
      err.code = 'ETIMEDOUT';
      err.isPartTimeout = true;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([sender.send(partReq), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
