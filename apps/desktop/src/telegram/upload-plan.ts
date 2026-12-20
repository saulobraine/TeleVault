'use strict';

import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import {
  UPLOAD_PART_SIZE,
  UPLOAD_MAX_PARTS,
  LARGE_FILE_THRESHOLD,
  KB,
} from './protocol';
import { deriveDeterministicFileId } from './upload-helpers';
import { computePrefixSha256, LARGE_MESSAGE_THRESHOLD_BYTES } from './upload-part-checkpoint';
import { normalizePartSizeKib, VALID_PART_SIZES_KIB } from '../tuning';
import type { UploadCtx } from './protocol';

export interface TelegramUploadPlan {
  readonly fileId: UploadCtx['fileId'];
  readonly fileIdString: string;
  readonly size: number;
  readonly name: string;
  readonly isLarge: boolean;
  readonly partSize: number;
  readonly partCount: number;
  readonly prefixSha256: string;
  readonly ownerId: string;
  readonly dcId: number;
  readonly trackParts: boolean;
}

export interface CreateTelegramUploadPlanOptions {
  localPath: string;
  size: number;
  name: string;
  configuredPartSizeKib: number;
  ownerId?: string;
  dcId?: number;
  checkpointEnabled: boolean;
}

/**
 * Computes the single immutable Telegram upload identity used by both the
 * TypeScript and Rust executor paths. Checkpoint identity is deterministic
 * only for uploads whose sparse checkpointing is enabled.
 */
export async function createTelegramUploadPlan(
  options: CreateTelegramUploadPlanOptions,
): Promise<TelegramUploadPlan> {
  if (!Number.isSafeInteger(options.size) || options.size < 0) {
    throw new Error('Telegram upload size must be a non-negative safe integer');
  }

  const isLarge = options.size > LARGE_FILE_THRESHOLD;
  const configuredPartSize = normalizePartSizeKib(options.configuredPartSizeKib) * KB;
  const requestedPartSize = isLarge
    ? configuredPartSize
    : Math.min(UPLOAD_PART_SIZE, configuredPartSize);
  let partSize = requestedPartSize;

  if (Math.ceil(options.size / partSize) > UPLOAD_MAX_PARTS) {
    const requiredPartSize = Math.ceil(options.size / UPLOAD_MAX_PARTS);
    const upgradedKib = VALID_PART_SIZES_KIB.find(
      (kib) => kib * KB >= Math.max(requiredPartSize, requestedPartSize),
    );
    if (upgradedKib === undefined) {
      throw new Error(`Arquivo excede o limite do Telegram de ${UPLOAD_MAX_PARTS} partes.`);
    }
    partSize = upgradedKib * KB;
  }

  const partCount = Math.max(1, Math.ceil(options.size / partSize));
  const ownerId = options.ownerId ?? 'primary';
  const dcId = Number.isSafeInteger(options.dcId) && (options.dcId as number) >= 0
    ? options.dcId as number
    : 0;
  const trackParts = options.checkpointEnabled && options.size >= LARGE_MESSAGE_THRESHOLD_BYTES;
  const prefixSha256 = trackParts ? await computePrefixSha256(options.localPath) : '';
  const fileId = trackParts
    ? deriveDeterministicFileId(prefixSha256, options.name, options.size, partSize, ownerId, dcId)
    : readBigIntFromBuffer(generateRandomBytes(8), true, true);

  return Object.freeze({
    fileId,
    fileIdString: fileId.toString(),
    size: options.size,
    name: options.name,
    isLarge,
    partSize,
    partCount,
    prefixSha256,
    ownerId,
    dcId,
    trackParts,
  });
}
