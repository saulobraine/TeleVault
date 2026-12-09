'use strict';
// Channel management methods now live on TelegramStorage (see storage.ts).
// This module remains the re-export surface for channel TTL helpers.

export { ensureNoAutoDelete } from './channel-ttl';
export type {
  TtlClient,
  TtlLogger,
  AutoDeleteWarning,
  EnsureNoAutoDeleteOptions,
  EnsureNoAutoDeleteResult,
} from './channel-ttl';
