'use strict';
// Virtual drive index: maps normalized folder/file paths to Telegram message parts.
// Barrel re-export of ./index-store/index-store module.

export { IndexStore, IndexLockBusyError } from './index-store/index-store';
export type { IndexStoreDeps, IndexStoreFs } from './index-store/index-store';
export { normalizePath, keyOf, parentOf, baseOf, partTag } from './index-store/paths';
export { normalizePath as norm, partTag as tagParte } from './index-store/paths';
export type {
  IndexJson,
  IndexMeta,
  IndexNode,
  IndexPart,
  IndexStats,
  ChatRef,
  FolderChannelEntry,
  SyncChatEntry,
} from './index-store/types';
export { IndexStore as default } from './index-store/index-store';