'use strict';

export type LocalRootMode = 'backup' | 'mirror';

export type LocalDriveType = 'fixed' | 'removable' | 'network' | 'unknown';

export type LocalRootRuntimeState =
  | 'idle'
  | 'scanning'
  | 'syncing'
  | 'paused'
  | 'disconnected'
  | 'error';

export interface LocalDriveInfo {
  letter: string;
  rootPath: string;
  label: string;
  totalBytes: number;
  freeBytes: number;
  driveType: LocalDriveType;
  isSystemDrive: boolean;
}

export interface LocalRootConfig {
  id: string;
  localPath: string;
  displayName: string;
  remotePath: string;
  mode: LocalRootMode;
  isDrive: boolean;
  isSystemDrive: boolean;
  paused: boolean;
  ignoreDevArtifacts?: boolean;
  customExclusions: string[];
  createdAt: number;
}

export interface LocalRootStatus {
  id: string;
  localPath: string;
  displayName: string;
  remotePath: string;
  mode: LocalRootMode;
  isDrive: boolean;
  isSystemDrive: boolean;
  paused: boolean;
  ignoreDevArtifacts?: boolean;
  state: LocalRootRuntimeState;
  exclusions: string[];
  lastSyncAt?: number;
  pendingCount: number;
  error?: string;
}

export interface LocalRootPreview {
  normalizedPath: string;
  isDrive: boolean;
  isSystemDrive: boolean;
  suggestedName: string;
  remotePath: string;
  exclusions: string[];
  warnings: string[];
  overlapWith?: string;
}

export interface PreviewLocalRootInput {
  localPath: string;
  mode: LocalRootMode;
  displayName?: string;
  ignoreDevArtifacts?: boolean;
}

export interface AddLocalRootInput {
  localPath: string;
  displayName?: string;
  mode: LocalRootMode;
  ignoreDevArtifacts?: boolean;
  customExclusions?: string[];
}

export interface UpdateLocalRootModeInput {
  id: string;
  mode: LocalRootMode;
}

export interface SetLocalRootPausedInput {
  id: string;
  paused: boolean;
}

export interface RemoveLocalRootInput {
  id: string;
  deleteRemote: boolean;
}

export interface RemoveLocalRootResult {
  removed: boolean;
  deletedRemote: boolean;
}

export interface PickLocalFolderResult {
  canceled: boolean;
  path?: string;
}

export interface LocalSyncFsEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
}

export interface LocalSyncFileStats {
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
  dev?: number;
  ino?: number;
}

export interface LocalSyncFsAdapter {
  exists(targetPath: string): Promise<boolean>;
  lstat(targetPath: string): Promise<LocalSyncFileStats>;
  realpath?(targetPath: string): Promise<string>;
  readdir(targetPath: string): Promise<LocalSyncFsEntry[]>;
  mkdir(targetPath: string): Promise<void>;
  readFile(targetPath: string): Promise<Buffer>;
  writeFile(targetPath: string, data: Buffer): Promise<void>;
  removeFile(targetPath: string): Promise<void>;
  openReadStream?(targetPath: string): NodeJS.ReadableStream;
}

export interface LocalSyncRemoteFile {
  relativePath: string;
  size: number;
  mtimeMs: number;
}

export interface LocalSyncRemoteClient {
  listFiles(remotePrefix: string): Promise<LocalSyncRemoteFile[]>;
  uploadFile(remotePath: string, localPath: string, size: number, mtimeMs: number): Promise<void>;
  downloadFile(remotePath: string, localPath: string, mtimeMs: number, expectedSize?: number): Promise<void>;
  deleteFile(remotePath: string): Promise<void>;
  deletePrefix(remotePrefix: string): Promise<boolean>;
}

export interface LocalSyncJournalEntry {
  relativePath: string;
  size: number;
  mtimeMs: number;
}

export interface LocalSyncRetryEntry {
  relativePath: string;
  attempts: number;
  nextAttemptAt: number;
  kind?: 'transient' | 'permanent';
  reason?: string;
  size?: number;
  mtimeMs?: number;
}

export interface LocalSyncJournalSnapshot {
  entries: Record<string, LocalSyncJournalEntry>;
  retries?: Record<string, LocalSyncRetryEntry>;
}
