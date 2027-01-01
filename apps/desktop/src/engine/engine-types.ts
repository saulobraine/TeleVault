'use strict';
// Shared public types for the Engine facade and its collaborators.
import type { VaultMeta } from '../crypto';
import type { SavedChannel } from '../telegram';
import type { IntegrityResult } from './integrity-checker';
import type { LocalRootConfig } from '../local-sync/types';

/** Structured multi-bot accelerator entry. */
export interface BotConfigEntry {
  id: string;
  name: string;
  token: string;
  enabled?: boolean;
  disabledReason?: string;
  disabledAt?: number;
  disabledSource?: 'manual' | 'automatic';
}

/** Persisted application configuration. */
export interface EngineConfig {
  apiId?: string;
  apiHash?: string;
  session?: string;
  channel?: SavedChannel | null;
  letter?: string;
  cacheSizeGB?: number;
  pastaCache?: string;
  cacheDir?: string;
  letraPreferida?: string;
  modoMontagem?: string;
  mountMode?: string;
  autoMount?: boolean;
  autoStart?: boolean;
  miniaturas?: boolean;
  /** Consider dev/pre-release tags in the updater feed too. */
  receberPreRelease?: boolean;
  /** Automatic update checks. Absent means enabled; only an explicit false disables. */
  atualizacaoAutomatica?: boolean;
  transfersSimultaneas?: unknown;
  webdavPort?: number;
  webdavToken?: string;
  syncAuto?: boolean;
  /** Global sync pause gate; absent/false means sync runs normally. */
  syncPaused?: boolean;
  pastasCanais?: boolean;
  lastBackupMsgId?: number | null;
  vault?: VaultMeta | null;
  masterKey?: unknown;
  syncRootPath?: string;
  /** Logical part size in MiB (1..1999), with AES-GCM overhead under 4000 MTProto parts. */
  partSizeMib?: number;
  /** Aggregate upload rate limit in KiB/s (0 = unlimited). */
  uploadLimitKibPerSec?: number;
  /** Aggregate download rate limit in KiB/s (0 = unlimited). */
  downloadLimitKibPerSec?: number;
  /** Version of the persisted adaptive upload recovery policy migration. */
  uploadRecoveryPolicyVersion?: number;
  /** Persisted Telegram & upload tuning overrides. */
  tuning?: Record<string, unknown>;
  /** Legacy list of accelerator bot tokens. */
  botTokens?: string[];
  /** Structured accelerator bot entries with id, name, and token. */
  bots?: BotConfigEntry[];
  /** Configured external local folders and drives synced under /Computadores/<host>/<name>. */
  localRoots?: LocalRootConfig[];
  [key: string]: unknown;
}

/** Hydrated file entry returned by NVMe cache stats. */
export interface NvmeCacheFileEntry {
  path: string;
  allocatedBytes: number;
  lastAccessMs: number;
  pinState: string;
  inSync: boolean;
}

/** Structured error returned by a context-menu operation. */
export interface ContextActionError {
  path?: string;
  code?: string;
  message: string;
}

/** Backward-compatible result contract shared by context action handlers. */
export interface ContextActionResult {
  ok: boolean;
  accepted?: boolean;
  action: string;
  path: string;
  itemType?: 'file' | 'dir';
  processedCount?: number;
  successCount?: number;
  skippedCount?: number;
  failedCount?: number;
  errors?: Array<string | ContextActionError>;
  operationId?: string;
}

/** Native Cloud Files runtime controller injected by the main process. */
export interface NativeMountController {
  readonly running: boolean;
  readonly starting?: boolean;
  readonly syncRootPath: string;
  start(): Promise<boolean>;
  stop(): Promise<void>;
  setSyncRootPath?(syncRootPath: string): void;
  getCacheStats?(): Promise<{
    mode: 'cfapi' | 'rclone';
    totalAllocatedBytes: number;
    maxCacheBytes: number;
    hydratedCount: number;
    hydratedFiles: NvmeCacheFileEntry[];
    skippedCount?: number;
    statsComplete?: boolean;
  }>;
  clearCache?(): Promise<{ evictedCount: number; freedBytes: number; mode?: string }>;
  performFileAction?(action: 'pin' | 'dehydrate' | 'syncFolder', relPath: string): Promise<ContextActionResult & {
    dehydratedCount?: number;
  }>;
  status?(): { running?: boolean; pendingOps?: number };
  onRemotePathUpdated?(remotePath: string): void;
}

/** Constructor options for {@link Engine}. */
export interface EngineOptions {
  dataDir: string;
  rclonePath: string;
  config?: EngineConfig;
  saveConfig?: (cfg: EngineConfig) => void;
  log?: (line: string) => void;
  onState?: (state: unknown) => void;
  canRememberKey?: boolean;
  safeStorageProvider?: () => import('./part-checkpoint-wiring').CheckpointSafeStorage | null;
  getWindowMaximized?: () => boolean;
  onIntegrityEvent?: ((result: IntegrityResult) => void) | null;
  appVersion?: string;
  nativeMount?: NativeMountController | null;
  updateController?: UpdateController | null;
}

/** UI-facing update status. */
export interface UpdateStatus {
  state: string;
  version: string | null;
  error: string | null;
}

/** Updater surface the engine drives when the pre-release toggle changes. */
export interface UpdateController {
  setAllowPrerelease(enabled: boolean): boolean;
  checkForUpdates(): Promise<UpdateStatus>;
  /** Stops every future check/download/install. */
  disable?(): void;
  /** Re-arms after {@link disable}. */
  enable?(): void;
}

/** Authenticated Telegram user summary. */
export interface EngineUser {
  id: string;
  name: string;
  username: string;
  phone: string;
  photoDataUrl?: string | null;
}

/** QR login payload shown by the UI. */
export interface QrPayload {
  dataUrl: string;
  expires: number;
}

/** QR login cancellation control. */
export interface QrCancel {
  cancelled: boolean;
  wake?: (() => void) | null;
}