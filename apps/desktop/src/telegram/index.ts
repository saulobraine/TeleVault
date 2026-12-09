'use strict';
// Barrel for the Telegram storage module tree. The imports below attach the
// remaining feature areas to TelegramStorage.prototype at load time (dialogs,
// channels and prewarm are covered via storage.ts now).
import './upload';
import './channels';
import './reader';
import './dialogs';
import './index-backup';

import { findPeIconRegion, extractMediaInfo } from './media-info';

export { TelegramStorage } from './storage';
export { ensureNoAutoDelete, inspectAutoDelete } from './channel-ttl';
export type {
  TtlClient,
  TtlLogger,
  AutoDeleteWarning,
  AutoDeleteState,
  EnsureNoAutoDeleteOptions,
  EnsureNoAutoDeleteResult,
} from './channel-ttl';
export { MediaDcConnectionPool } from './media-dc-pool';
export type { PoolLane, MediaDcPoolStats, MediaDcPoolOptions } from './media-dc-pool';
export { SmallFilePacker, crc32Of, SMALL_FILE_THRESHOLD, PACK_MAX_BYTES, PACK_WINDOW_MS } from './small-file-packer';
export type { PackBatch, PackedEntry, ParsedContainer, SmallFilePackerOptions } from './small-file-packer';
export { findPeIconRegion, extractMediaInfo };
export type {
  ExtractedMediaInfo,
  PeIconRegion,
  TgMessage,
  TelegramStorageOptions,
  SavedChannel,
  EnsuredChannel,
  ChannelRef,
  CryptoContext,
  DialogEntry,
  FindIndexResult,
} from './protocol';
export { CHANNEL_TITLE, INDEX_FILE_NAME, ENC_INDEX_FILE_NAME } from './protocol';

export const peIconRegion = findPeIconRegion;
export const mediaInfo = extractMediaInfo;