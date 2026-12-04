'use strict';
// Mount timeouts, activity windows and cache-directory patterns.

export const MOUNT_TIMEOUT_MS = 180000;
export const MOUNT_TIMEOUT_EMPTY_MS = 30000;
export const MOUNT_ACTIVITY_WINDOW_MS = 120000;
export const MOUNT_ACTIVITY_EXTEND_MS = 120000;
export const MOUNT_TIMEOUT_MAX_MS = 1800000;
export const WEBDAV_CACHE_DIR_RE = /^[:：]webdav\{.+\}$/;
export const DIRTY_META_RE = /"Dirty"\s*:\s*true/;