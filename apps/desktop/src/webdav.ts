'use strict';
// Barrel for ./webdav/ — re-exports the WebDAV server API.

export { DriveServer } from './webdav/server';
export { clampMaxUploads, UploadPool } from './webdav/upload-pool';
export { createTracker } from './webdav/tracker';
export { cleanupTempFiles, removeOrphanPart } from './webdav/temp-files';
export { groupOrphanParts, deleteOrphanParts } from './webdav/orphans';
export { dispatchMethod } from './webdav/router';
export { handleGet } from './webdav/download';
export { handlePut } from './webdav/put';
export { handleDelete, handleMkcol, handleMoveCopy, handleLock } from './webdav/mutations';
export { handlePropfind, handleProppatch } from './webdav/listing';
export { validatePutTarget, receiveAndEncryptPut, cleanupPutParts } from './webdav/put-receive';
export { uploadEncryptedParts, rollbackUploadedParts, createCheckpointStore } from './webdav/put-upload';
export { UploadCheckpointStore, checkpointPartsToIndexParts } from './webdav/upload-checkpoint';
export type { CheckpointPart, UploadCheckpoint, CheckpointMatchTarget } from './webdav/upload-checkpoint';
export type { PartProgressState, PartProgressStatus } from './webdav/types';
export { rawPathname, stripTokenPrefix, isAuthorized } from './webdav/paths';
export { readBody } from './webdav/body';
export { parseByteRange } from './webdav/range';
export { buildPropXml, encodeHref, escapeXml, formatPartTag, formatEtag, extractProppatchNames } from './webdav/xml';
export {
  PART_SIZE_BLOCKS,
  PART_PLAIN_MAX,
  FAKE_TOTAL_BYTES,
  DAV_ALLOW_HEADER,
  MIME_BY_EXT,
  ERROR_STATUS_MAP,
  XML_ESCAPE_MAP,
} from './webdav/constants';
export type {
  ErrorLike,
  IsCancelledFn,
  TransferControl,
  ReadCryptoContext,
  WebdavStorage,
  DriveHooks,
  TransferEvent,
  DriveServerOptions,
  TransferTracker,
  UploadSlot,
  PutPartMeta,
  PutState,
  RangeInfo,
  StrippedPath,
  DavRequest,
  DriveContext,
} from './webdav/types';