// Shared WebDAV types. Field/method names are part of the public contract.
import type { IncomingMessage } from 'node:http';
import type { WriteStream } from 'node:fs';
import type { IndexStore, IndexNode, IndexPart, ChatRef } from '../index-store';
import type { BlockChunkEncryptor, EncryptedEnvelope } from '../crypto';
import type { UploadPool } from './upload-pool';
import type { PendingPublicationOwner, PublicationJournalState } from './upload-checkpoint';

/** Error-like shape read from caught values and thrown objects. */
export interface ErrorLike {
  code?: string;
  message?: string;
  stack?: string;
}

/** A cancellation predicate with an optional listener hook. */
export interface IsCancelledFn {
  (): boolean;
  onCancel?: (fn: () => void) => () => void;
  cancel?: () => void;
}

/** Control hooks registered for an active transfer so the UI can pause/resume/cancel it. */
export interface TransferControl {
  pause?: () => boolean;
  resume?: () => boolean;
  cancel: () => void;
  /** Re-sends one part of a live transfer; false when that part is not retryable. */
  retryPart?: (partIndex: number) => boolean;
}

/** Crypto context needed to decrypt an encrypted byte range. */
export interface ReadCryptoContext {
  fileKey: Buffer;
  fileId: string;
  partIndex: number;
}

/** Storage surface the WebDAV server needs from the Telegram backend. */
export interface WebdavStorage {
  readRange(part: IndexPart, start: number, end: number, cryptoCtx?: ReadCryptoContext | null): AsyncGenerator<Buffer>;
  uploadFile(
    localPath: string,
    displayName?: string,
    caption?: string,
    onProgress?: (p: number, botName?: string) => void,
    ref?: ChatRef | null,
    isCancelled?: () => boolean,
    waitIfPaused?: () => Promise<void>,
    randomId?: string,
    preferredOwnerId?: string,
    onOwnerSelected?: (ownerId: string, reservationId?: string) => Promise<void>,
    onPublicationState?: (status: 'sending' | 'unknown' | 'rejected' | 'confirmed', msgId?: number) => Promise<void>,
    publicationId?: string,
    preferredReservationId?: string,
    partIndex?: number
  ): Promise<{ msgId: number; size: number }>;
  completePublication?(publicationId: string): Promise<void>;
  listConfirmedPublications?(): Promise<Array<{ operationId: string; msgId: number }>>;
  deleteMessages(ids: number[], ref?: ChatRef | null): Promise<void>;
  messagesExist?(ref: ChatRef | null, ids: number[]): Promise<boolean[]>;
}

/** Folder-sync hooks wired by the engine. */
export interface DriveHooks {
  onList?: (files: IndexNode[]) => void;
  channelFor?: (reqPath: string) => Promise<ChatRef | null> | ChatRef | null;
  beforeDelete?: (reqPath: string) => boolean;
  onFolderCreated?: (reqPath: string) => void;
  onMoved?: (from: string, to: string, isCopy: boolean) => void;
}

/** Transfer completed event surfaced to the UI. */
export interface TransferEvent {
  id: string;
  type: string;
  direction: 'download' | 'upload';
  name: string;
  path: string;
  done: number;
  total: number;
  started: number;
  finishedAt: number;
  ts: number;
  status?: 'error';
  error?: string;
}

/** Constructor options for {@link DriveServer}. */
export interface DriveServerOptions {
  index: IndexStore;
  storage?: WebdavStorage | null;
  tmpDir: string;
  token?: string | null;
  log?: (...args: unknown[]) => void;
  onActivity?: () => void;
  onTransferComplete?: (item: TransferEvent) => void;
  onTransferError?: (item: TransferEvent & { status: 'error'; error: string }) => void;
  hooks?: DriveHooks;
  getMasterKey?: () => Buffer | null;
  getVaultEpoch?: () => number;
  /** Logical part size in MiB; one part = one Telegram message. */
  getPartSizeMib?: () => number;
  /** Maximum logical Telegram messages dispatched concurrently by one PUT. */
  getLogicalPartConcurrency?: () => number;
  maxUploads?: unknown;
  checkpointDir?: string;
  /** Headless CLI can defer deletion of old parts until encrypted index publication is confirmed. */
  preserveReplacedParts?: boolean;
  /** Park a failed logical part awaiting a UI retry signal instead of aborting the PUT. */
  allowPartRetryPark?: boolean;
  /** How long a failed part may park before the PUT aborts with the original error. */
  partRetryParkMs?: number;
  /** Periodic progress-stream heartbeat interval (ms) while a PUT is parked in an internal wait. Default 15000. */
  progressHeartbeatMs?: number;
  /** Idle watchdog window for a silent download stall; defaults to 120s (download.ts). */
  downloadIdleTimeoutMs?: number;
  /** Total cap override for one download (ms); defaults to downloadBackstopTimeoutMs. */
  downloadBackstopMs?: number;
  /** Debounce (ms) before the post-transfer cache reclaim runs. Default 8000. */
  reclaimDebounceMs?: number;
  /** Bounded drain (ms) for in-flight transfers on close(). Default 5000. */
  closeDrainTimeoutMs?: number;
  /** Waits for external connectivity before a new remote read or part send. */
  waitForConnectivity?: (isCancelled?: IsCancelledFn) => Promise<void>;
  /** Current reachability state, used only for transfer telemetry. */
  isConnectivityAvailable?: () => boolean;
}

/** Options for {@link DriveServer.close}: per-call override of the drain bound. */
export interface DriveServerCloseOptions {
  drainTimeoutMs?: number;
}

/** Per-part upload progress state for the Transferências accordion. */
export type PartProgressStatus = 'pending' | 'uploading' | 'done' | 'error';

export interface PartProgressState {
  partIndex: number;
  totalParts: number;
  plainSize: number;
  doneBytes: number;
  status: PartProgressStatus;
  msgId?: number;
  error?: string;
}

/** Live transfer tracker shown in the UI. */
export interface TransferTracker {
  id: string;
  type: string;
  name: string;
  path: string;
  done: number;
  total: number;
  started: number;
  speedBps: number;
  error?: string;
  paused?: boolean;
  manualPaused?: boolean;
  /** The transfer is parked at a safe boundary while public connectivity is offline. */
  connectivityPaused?: boolean;
  /** True while this upload waits for a pool slot (visible but not yet sending). */
  queued?: boolean;
  phase?: string;
  warning?: number;
  botName?: string;
  partsState?: PartProgressState[];
  _sampleAt: number;
  _sampleDone: number;
  _changedAt: number;
  set(done: number): void;
}

/** A concurrency-gated upload slot. */
export interface UploadSlot {
  paused: boolean;
  manualPaused: boolean;
  tracker: TransferTracker | null;
  _resumeResolvers: Array<() => void>;
  resume(): void;
  pause(): void;
  setManualPause(paused: boolean): boolean;
  waitIfPaused(isCancelled?: IsCancelledFn): Promise<void>;
}

/** A temp file holding one encrypted part during upload. */
export interface PutPartMeta {
  filePath: string;
  stream: WriteStream;
  enc: BlockChunkEncryptor;
  partIndex: number;
  plainSize: number;
  encSize: number;
}

/** Mutable state of an in-flight PUT. */
export interface PutState {
  fileId: string;
  fileKey: Buffer;
  wrappedKey: EncryptedEnvelope | null;
  /** Owner account durably selected for the next unconfirmed SendMedia. */
  pendingPublication?: { partIndex: number; ownerId: string; reservationId?: string };
  publicationState?: { status: 'prepared' | 'sending' | 'unknown' | 'rejected' | 'confirmed' | 'committed'; partIndex: number; randomId?: string; ownerId: string; msgId?: number; reservationId?: string };
  pendingPublications?: Map<number, PendingPublicationOwner>;
  publicationStates?: Map<number, PublicationJournalState>;
  committedParts?: Map<number, IndexPart>;
  partProgressBytes?: Map<number, number>;
  startEpoch: number;
  partSizeMib: number;
  contentSha256: string;
  tmpId: string;
  partsMeta: PutPartMeta[];
  uploadedParts: IndexPart[];
  ref: ChatRef | null;
  totalPlain: number;
  totalEnc: number;
  cur: PutPartMeta | null;
  nextPartIndex: number;
  ends: Promise<void>[];
  recvAt: TransferTracker;
  /** Tracker único do arquivo (nascido na entrada como recebendo; convertido
   *  na espera da licença e reusado como enviando). Ausente = criar no upload. */
  uploadTracker?: TransferTracker;
  /** Logs2 ressalva B: ack de progresso DESTE request (100 + header), setado
   *  por handlePut e lido de state em sendPartsSequentially. Nunca em ctx
   *  compartilhado — PUTs concorrentes não cruzam handles. */
  progressAck?: (partIndex: number, totalParts: number) => void;
  /** Progresso real do envio ao Telegram (não equivale a checkpoint persistido). */
  progressActivity?: (partIndex: number, totalParts: number, fraction: number) => void;
  /** Estágio atual da espera interna para o heartbeat de progresso do PUT. */
  progressStage?: (detail: string) => void;
  /** Trabalho local na recepção (backpressure/flush em disco) que mantém o
   *  heartbeat permitido; ocioso aguardando bytes do cliente fica bloqueado. */
  progressLocalWork?: (active: boolean) => void;
}

/** Parsed HTTP byte range. */
export interface RangeInfo {
  start: number;
  end: number;
  status: number;
}

/** Token-prefix stripping result. */
export interface StrippedPath {
  matched: boolean;
  path: string;
}

/** Request augmented with the matched URL prefix. */
export type DavRequest = IncomingMessage & { _urlPrefix?: string };

/** Mutable server surface shared by the request handlers. */
export interface DriveContext {
  index: IndexStore;
  storage: WebdavStorage | null;
  hooks: DriveHooks;
  tmpDir: string;
  checkpointDir?: string;
  preserveReplacedParts?: boolean;
  allowPartRetryPark?: boolean;
  partRetryParkMs?: number;
  /** Periodic progress-stream heartbeat interval (ms) while a PUT is parked in an internal wait. Default 15000. */
  progressHeartbeatMs?: number;
  /** Idle watchdog window for a silent download stall; defaults to 120s (download.ts). */
  downloadIdleTimeoutMs?: number;
  /** Total cap override for one download (ms); defaults to downloadBackstopTimeoutMs. */
  downloadBackstopMs?: number;
  /** Connectivity gate shared by all transfer directions. */
  waitForConnectivity?: (isCancelled?: IsCancelledFn) => Promise<void>;
  isConnectivityAvailable?: () => boolean;
  token: string | null;
  log: (...args: unknown[]) => void;
  onActivity: () => void;
  onTransferComplete: (item: TransferEvent) => void;
  onTransferError?: (item: TransferEvent & { status: 'error'; error: string }) => void;
  getMasterKey: () => Buffer | null;
  getVaultEpoch: () => number;
  /**
   * Logical part size for new uploads, in MiB. Each part becomes one Telegram
   * message, so this decides both the recovery granularity and how large a file
   * can be before it needs splitting. Reads resolve parts from the index, so
   * changing this only affects new uploads.
   */
  getPartSizeMib: () => number;
  getLogicalPartConcurrency: () => number;
  active: Map<string, TransferTracker>;
  _tmpInUse: Set<string>;
  uploads: UploadPool;
  lastRequestAt: number;
  _track(type: string, name: string, total: number, relPath?: string): TransferTracker;
  _untrack(tracker: TransferTracker): void;
  registerTransferControl(id: string, control: TransferControl): void;
  /**
   * Asks for a cache re-evaluation after a transfer finishes. Debounced by the
   * server and wired to the CfApi evictor; must never throw.
   */
  requestCacheReclaim?(reason: 'upload' | 'download'): void;
}