'use strict';
// Shared protocol types, tunables and small helpers for the Telegram storage layer.
import fs = require('node:fs');
import bigInt = require('big-integer');
import brand = require('../brand');
import * as cryptoMod from '../crypto';
import type { IndexPart, IndexJson, ChatRef } from '../index-store';
import type { AutoDeleteWarning } from './channel-ttl';
import type { BotPoolEntry } from './bot-pool';

export type { ChatRef, AutoDeleteWarning };

export const CHANNEL_TITLE = brand.channelTitle;
export const CHANNEL_MARK = brand.channelMark;
export const FOLDER_CHANNEL_MARK = brand.folderChannelMark;
export const INDEX_FILE_NAME = brand.indexFileName;
export const ENC_INDEX_FILE_NAME = brand.encryptedIndexFileName || 'televault-index.bin';
export const CHUNK_SIZE = cryptoMod.ENC_BLOCK_SIZE; // 1 MiB per request (upload.GetFile max)
export const UPLOAD_CONCURRENCY = 2; // parts in flight at once (one shared, adaptive global gate — never N sockets -> AUTH_KEY_DUPLICATED)
export const UPLOAD_MIN_INTERVAL_MS = 170; // floor of the adaptive interval between part starts (~6 starts/s -> ~3 MiB/s @512 KiB, the sustained ceiling)
export const UPLOAD_START_INTERVAL_MS = 250; // starts a bit conservative; the gate speeds up on clean streaks toward the floor
export const UPLOAD_MAX_INTERVAL_MS = 8000; // ceiling: allow real backoff under sustained flood without starving completely
export const UPLOAD_FLOOD_INTERVAL_MS = 500; // floor after a flood so retries never slam back at 250ms immediately
export const UPLOAD_FLOOD_MARGIN_MS = 2500; // margin added to retry_after before the whole gate resumes
export const UPLOAD_JITTER_MS = 100; // anti-burst jitter so retries never re-align
export const UPLOAD_FLOOD_COOLDOWN_MS = 5000; // brief 1-worker regime after a flood; long enough to absorb the retry_after, short enough not to throttle for half a minute
export const UPLOAD_PART_SIZE = 512 * 1024;
export const UPLOAD_MAX_PARTS = 4000;
export const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024;
export const KB = 1024;

export const SESSION_REVOKED_RE = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/;
export const TRANSIENT_NET_RE = /TIMEOUT|ECONNRESET|closed|disconnect|socket hang up/i;
export const TRANSIENT_MEDIA_RE = /TIMEOUT|ECONNRESET|closed|disconnect|socket hang up|FLOOD/i;
export const CHANNEL_MISSING_RE = /CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/;
export const PREWARM_FILE_RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
export const PREWARM_TAIL_RE = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i;

export const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-flac': '.flac',
  'audio/flac': '.flac',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/vnd.android.package-archive': '.apk',
};

export type BigIntLike = ReturnType<typeof bigInt>;

/** Media extracted from a Telegram message. */
export interface ExtractedMediaInfo {
  name?: string;
  size?: number;
  mime?: string;
  thumb?: string;
  [key: string]: unknown;
}

/** PE icon region located inside the first chunk of an executable. */
export interface PeIconRegion {
  inicio: number;
  tam: number;
}

/** Attribute stored on a Telegram document. */
export interface TgDocAttribute {
  fileName?: string;
  performer?: string;
  title?: string;
  voice?: boolean;
  roundMessage?: boolean;
  [key: string]: unknown;
}

/** Telegram document payload. */
export interface TgDocument {
  size?: number | bigint;
  mimeType?: string;
  attributes?: TgDocAttribute[];
  thumbs?: TgPhotoSize[] | null;
  dcId?: number;
  id: BigIntLike;
  accessHash: BigIntLike;
  fileReference: Buffer;
}

/** Telegram photo size variant. */
export interface TgPhotoSize {
  type?: string;
  size?: number;
  sizes?: number[];
  bytes?: Buffer;
  w?: number;
  h?: number;
}

/** Telegram photo payload. */
export interface TgPhoto {
  sizes?: TgPhotoSize[];
  dcId?: number;
  id: BigIntLike;
  accessHash: BigIntLike;
  fileReference: Buffer;
}

/** Telegram message media (document or photo). */
export interface TgMedia {
  document?: TgDocument | null;
  photo?: TgPhoto | null;
}

/** Minimal Telegram message shape used across this module. */
export interface TgMessage {
  id: number;
  date?: number;
  message?: string;
  media?: TgMedia | null;
  [key: string]: unknown;
}

/** Telegram user returned by getMe(). */
export interface TgUser {
  id: unknown;
  firstName?: string;
  lastName?: string;
  username?: string;
  phone?: string;
}

/** A connected MTProto sender. */
export interface TgSender {
  send(req: unknown): Promise<unknown>;
  isConnected(): boolean;
}

/** Options for iterating dialogs. */
export interface IterDialogsOptions {
  limit?: number;
}

/** Options for iterating messages. */
export interface IterMessagesOptions {
  minId?: number;
  waitTime?: number;
  filter?: unknown;
}

/** Client surface used by this module (wraps GramJS). */
export interface TgClient {
  session: { dcId?: number; save(): string; invalidateDc?(dcId: number): boolean };
  setLogLevel(level: string): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  invoke(req: unknown): Promise<unknown>;
  invokeWithSender(req: unknown, sender: unknown): Promise<unknown>;
  getMe(): Promise<TgUser>;
  downloadProfilePhoto?(entity: string, options: { isBig: boolean }): Promise<Buffer | string | undefined>;
  checkAuthorization(): Promise<boolean>;
  sendCode(api: { apiId: number; apiHash: string }, phone: string): Promise<{ phoneCodeHash: string; isCodeViaApp: boolean }>;
  sendFile(peer: unknown, opts: Record<string, unknown>): Promise<TgMessage>;
  uploadFile(opts: Record<string, unknown>): Promise<unknown>;
  getResponseMessage(request: unknown, result: unknown, peer: unknown): Promise<TgMessage>;
  getMessages(peer: unknown, opts: Record<string, unknown>): Promise<TgMessage[]>;
  forwardMessages(peer: unknown, opts: Record<string, unknown>): Promise<TgMessage[]>;
  downloadMedia(msg: unknown, opts: Record<string, unknown>): Promise<Buffer>;
  uploadFile(opts: Record<string, unknown>): Promise<unknown>;
  getResponseMessage(request: unknown, result: unknown, peer: unknown): Promise<TgMessage>;
  getSender(dcId?: number): Promise<TgSender>;
  iterDialogs(opts?: IterDialogsOptions): AsyncIterable<{ entity: unknown }>;
  iterMessages(peer: unknown, opts?: IterMessagesOptions): AsyncIterable<TgMessage>;
  addEventHandler(handler: (u: unknown) => void): void;
  removeEventHandler(handler: (u: unknown) => void): void;
  _switchDC(dcId: number): Promise<void>;
}

/** Constructor options for {@link TelegramStorage}. */
export interface TelegramStorageOptions {
  apiId: number | string;
  apiHash: string;
  session?: string | null;
  log?: (...args: unknown[]) => void;
  cacheDir?: string | null;
  partCheckpointDir?: string | null;
  partCheckpointKeyProvider?: import('./part-checkpoint-key').PartCheckpointKeyProvider | null;
  publicationJournalDir?: string | null;
  onAutoDeleteWarning?: (warning: AutoDeleteWarning) => void;
}

/** Persisted main channel reference. */
export interface SavedChannel {
  id?: string | number;
  hash?: string | number;
  title?: string;
}

/** Result of ensureChannel(). */
export interface EnsuredChannel {
  id: string;
  hash: string;
  title: string;
  created: boolean;
}

/** A chat/channel reference. */
export interface ChannelRef {
  type: string;
  id: string | number;
  hash?: string | number;
}

/** Upload timing statistics. */
export interface UploadStats {
  partSize?: number;
  partCount?: number;
  floods?: number;
  floodMs?: number;
  reenvios?: number;
  partesMs?: number;
}

/** Mutable upload state shared by workers. */
export interface UploadState {
  uploaded: number;
  next: number;
  error: unknown;
  floods: number;
  floodMs: number;
  retries: number;
  /** Ephemeral, non-secret identifier shared by phase logs for one upload run. */
  correlationId?: string;
  lastBotName?: string;
  /** Total upload size, used only for progress-fraction heartbeats. */
  totalBytes?: number;
}

/** Context for a single parallel upload. */
export interface UploadCtx {
  fh: fs.promises.FileHandle;
  localPath: string;
  size: number;
  partSize: number;
  partCount: number;
  fileId: BigIntLike;
  isLarge: boolean;
  state: UploadState;
  onProgress?: (p: number, botName?: string) => void;
  isCancelled?: () => boolean;
  waitIfPaused?: () => Promise<void>;
  owner?: BotPoolEntry;
  priority?: 'high' | 'normal';
}

/** Read state carried between chunk attempts. */
export interface ChunkState {
  /** Forces a metadata lookup after Telegram rejects a cached file reference. */
  refRefresh?: boolean;

  /** Bounded number of metadata refreshes attempted for this chunk. */
  refRefreshAttempts?: number;
  dcId?: number;
  [key: string]: unknown;
}

/** Crypto context required to decrypt encrypted byte ranges. */
export interface CryptoContext {
  fileKey: Buffer;
  fileId: string;
  partIndex?: number;
}

/** A single prewarm target. */
export interface PrewarmItem {
  part: IndexPart;
  o: number;
  enc: boolean;
  k: string;
}

/** Dialog entry surfaced to the UI. */
export interface DialogEntry {
  key: string;
  title: string;
  kind: string;
  ref: ChatRef;
  criador: boolean;
  admin?: boolean;
  privado?: boolean;
}

/** Result of findLatestIndex(). */
export interface FindIndexResult {
  msgId: number;
  same?: boolean;
  locked?: boolean;
  rawBuf?: Buffer;
  kdf?: unknown;
  data?: IndexJson;
  encrypted?: boolean;
}

/** QR login cancellation control. */
export interface QrCancel {
  cancelled: boolean;
  wake?: (() => void) | null;
}

/** QR login loop state. */
export interface QrState {
  scanned: boolean;
  wake: (() => void) | null;
  onQr: (url: string, expires: number) => void;
}

/** A login token from ExportLoginToken. */
export interface QrToken {
  token: Buffer;
  expires: number;
}

// big-integer's overloads reject a `string | number` union, so branch to give each
// call a single type. Value-identical to calling `bigInt(v)` directly.
export function bigIntOf(v: string | number): bigInt.BigInteger {
  return typeof v === 'number' ? bigInt(v) : bigInt(String(v));
}

export { abortUploadError, isAbortError, isRecoverableWaitError, isWaitTimeoutError, raceCancel, raceTimeout, sleep, sleepCancelable } from '../cancel';
export type { CancellationCheck } from '../cancel';

export function partCacheScope(ref: ChatRef | null | undefined): string {
  return ref ? `${ref.type}${ref.id || ''}` : 'tdc';
}

export function parseKdfTag(messageText: unknown): { salt: unknown; scryptParams: unknown } | null {
  const match = /\bkdf:([A-Za-z0-9_-]+)/.exec(String(messageText || ''));
  if (!match) return null;
  try {
    const parsed = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as { s?: unknown; p?: unknown };
    if (parsed && parsed.s && parsed.p) return { salt: parsed.s, scryptParams: parsed.p };
  } catch {}
  return null;
}