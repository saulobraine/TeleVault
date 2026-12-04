'use strict';
// Barrel for ./telegram/ — re-exports the Telegram storage API.

export * from './telegram/index';
export * from './telegram/protocol';
export * from './tuning';
export type { Tuning } from './tuning';
export { findPeIconRegion, extractMediaInfo, formatMessageDate, selectLargestPhoto } from './telegram/media-info';
export { patchGramJsRequestState, instrumentRpc } from './telegram/storage';